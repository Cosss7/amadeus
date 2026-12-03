import { createRequire } from 'node:module';

const JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION_CLASS = 1;
const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS = 9;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;

const PROCESS_TERMINATE = 0x0001;
const PROCESS_SET_QUOTA = 0x0100;
const SYNCHRONIZE = 0x00100000;
const PROCESS_ASSIGN_ACCESS = PROCESS_SET_QUOTA | PROCESS_TERMINATE | SYNCHRONIZE;

const WAIT_OBJECT_0 = 0;
const ERROR_INVALID_PARAMETER = 87;

type NativeHandle = bigint | object;

export interface Win32JobStructLayout {
  readonly basicLimitInfoSize: number;
  readonly ioCountersSize: number;
  readonly extendedLimitInfoSize: number;
  readonly limitFlagsOffset: number;
  readonly basicAccountingInfoSize: number;
  readonly totalProcessesOffset: number;
  readonly activeProcessesOffset: number;
}

export type AssignProcessResult = 'assigned' | 'already_exited';

export interface Win32JobObject {
  readonly isClosed: boolean;
  readonly assignProcess: (pid: number) => AssignProcessResult;
  readonly queryActiveProcesses: () => number;
  readonly terminate: (exitCode?: number) => void;
  readonly close: () => void;
}

export class Win32JobError extends Error {
  readonly operation: string;
  readonly win32ErrorCode: number | undefined;

  constructor(operation: string, message: string, win32ErrorCode?: number) {
    super(
      win32ErrorCode !== undefined
        ? `${operation}: ${message} (Win32 error ${win32ErrorCode})`
        : `${operation}: ${message}`,
    );
    this.name = 'Win32JobError';
    this.operation = operation;
    this.win32ErrorCode = win32ErrorCode;
  }
}

interface Win32Kernel32Bindings {
  readonly layout: Win32JobStructLayout;
  readonly CreateJobObjectW: (jobAttributes: null, name: string | null) => NativeHandle | null;
  readonly SetInformationJobObject: (
    jobHandle: NativeHandle,
    infoClass: number,
    infoBuffer: Buffer,
    infoLength: number,
  ) => number;
  readonly QueryInformationJobObject: (
    jobHandle: NativeHandle,
    infoClass: number,
    infoBuffer: Buffer,
    infoLength: number,
    returnLength: null,
  ) => number;
  readonly OpenProcess: (desiredAccess: number, inheritHandle: number, processId: number) => NativeHandle | null;
  readonly AssignProcessToJobObject: (jobHandle: NativeHandle, processHandle: NativeHandle) => number;
  readonly TerminateJobObject: (jobHandle: NativeHandle, exitCode: number) => number;
  readonly WaitForSingleObject: (handle: NativeHandle, milliseconds: number) => number;
  readonly CloseHandle: (handle: NativeHandle) => number;
  readonly GetLastError: () => number;
  readonly SetLastError: (errorCode: number) => void;
}

let cachedBindings: Win32Kernel32Bindings | undefined;

export function isWin32Platform(): boolean {
  return process.platform === 'win32';
}

function loadWin32Kernel32(): Win32Kernel32Bindings {
  if (!isWin32Platform()) {
    throw new Win32JobError(
      'loadWin32Kernel32',
      `Windows Job Objects are only supported on win32 (got ${process.platform})`,
    );
  }
  if (cachedBindings !== undefined) {
    return cachedBindings;
  }

  const require = createRequire(import.meta.url);
  const koffi = require('koffi') as typeof import('koffi');
  const kernel32 = koffi.load('kernel32.dll');

  const BasicLimitInfo = koffi.struct('AMADEUS_JOBOBJECT_BASIC_LIMIT_INFORMATION', {
    PerProcessUserTimeLimit: 'int64',
    PerJobUserTimeLimit: 'int64',
    LimitFlags: 'uint32',
    MinimumWorkingSetSize: 'size_t',
    MaximumWorkingSetSize: 'size_t',
    ActiveProcessLimit: 'uint32',
    Affinity: 'uintptr_t',
    PriorityClass: 'uint32',
    SchedulingClass: 'uint32',
  });

  const IoCounters = koffi.struct('AMADEUS_IO_COUNTERS', {
    ReadOperationCount: 'uint64',
    WriteOperationCount: 'uint64',
    OtherOperationCount: 'uint64',
    ReadTransferCount: 'uint64',
    WriteTransferCount: 'uint64',
    OtherTransferCount: 'uint64',
  });

  const ExtendedLimitInfo = koffi.struct('AMADEUS_JOBOBJECT_EXTENDED_LIMIT_INFORMATION', {
    BasicLimitInformation: BasicLimitInfo,
    IoInfo: IoCounters,
    ProcessMemoryLimit: 'size_t',
    JobMemoryLimit: 'size_t',
    PeakProcessMemoryUsed: 'size_t',
    PeakJobMemoryUsed: 'size_t',
  });

  const BasicAccountingInfo = koffi.struct('AMADEUS_JOBOBJECT_BASIC_ACCOUNTING_INFORMATION', {
    TotalUserTime: 'int64',
    TotalKernelTime: 'int64',
    ThisPeriodTotalUserTime: 'int64',
    ThisPeriodTotalKernelTime: 'int64',
    TotalPageFaultCount: 'uint32',
    TotalProcesses: 'uint32',
    ActiveProcesses: 'uint32',
    TotalTerminatedProcesses: 'uint32',
  });

  const layout: Win32JobStructLayout = {
    basicLimitInfoSize: koffi.sizeof(BasicLimitInfo),
    ioCountersSize: koffi.sizeof(IoCounters),
    extendedLimitInfoSize: koffi.sizeof(ExtendedLimitInfo),
    limitFlagsOffset: koffi.offsetof(BasicLimitInfo, 'LimitFlags'),
    basicAccountingInfoSize: koffi.sizeof(BasicAccountingInfo),
    totalProcessesOffset: koffi.offsetof(BasicAccountingInfo, 'TotalProcesses'),
    activeProcessesOffset: koffi.offsetof(BasicAccountingInfo, 'ActiveProcesses'),
  };

  cachedBindings = {
    layout,
    CreateJobObjectW: kernel32.func(
      'void* __stdcall CreateJobObjectW(void* lpJobAttributes, const str16 lpName)',
    ) as Win32Kernel32Bindings['CreateJobObjectW'],
    SetInformationJobObject: kernel32.func(
      'int __stdcall SetInformationJobObject(void* hJob, int JobObjectInformationClass, void* lpJobObjectInformation, uint32 cbJobObjectInformationLength)',
    ) as Win32Kernel32Bindings['SetInformationJobObject'],
    QueryInformationJobObject: kernel32.func(
      'int __stdcall QueryInformationJobObject(void* hJob, int JobObjectInformationClass, void* lpJobObjectInformation, uint32 cbJobObjectInformationLength, void* lpReturnLength)',
    ) as Win32Kernel32Bindings['QueryInformationJobObject'],
    OpenProcess: kernel32.func(
      'void* __stdcall OpenProcess(uint32 dwDesiredAccess, int bInheritHandle, uint32 dwProcessId)',
    ) as Win32Kernel32Bindings['OpenProcess'],
    AssignProcessToJobObject: kernel32.func(
      'int __stdcall AssignProcessToJobObject(void* hJob, void* hProcess)',
    ) as Win32Kernel32Bindings['AssignProcessToJobObject'],
    TerminateJobObject: kernel32.func(
      'int __stdcall TerminateJobObject(void* hJob, uint32 uExitCode)',
    ) as Win32Kernel32Bindings['TerminateJobObject'],
    WaitForSingleObject: kernel32.func(
      'uint32 __stdcall WaitForSingleObject(void* hHandle, uint32 dwMilliseconds)',
    ) as Win32Kernel32Bindings['WaitForSingleObject'],
    CloseHandle: kernel32.func('int __stdcall CloseHandle(void* hObject)') as Win32Kernel32Bindings['CloseHandle'],
    GetLastError: kernel32.func('uint32 __stdcall GetLastError()') as Win32Kernel32Bindings['GetLastError'],
    SetLastError: kernel32.func(
      'void __stdcall SetLastError(uint32 dwErrCode)',
    ) as Win32Kernel32Bindings['SetLastError'],
  };

  return cachedBindings;
}

export function getWin32JobStructLayout(): Win32JobStructLayout {
  return loadWin32Kernel32().layout;
}

function isWin32PidDefinitelyDead(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (cause) {
    return (
      typeof cause === 'object' && cause !== null && 'code' in cause && (cause as { code?: unknown }).code === 'ESRCH'
    );
  }
}

export function createWin32JobObject(): Win32JobObject {
  const api = loadWin32Kernel32();
  api.SetLastError(0);
  const handle = api.CreateJobObjectW(null, null);
  if (handle === null) {
    const errCode = api.GetLastError();
    throw new Win32JobError('CreateJobObjectW', 'Failed to create Windows Job Object', errCode);
  }

  const limitBuffer = Buffer.alloc(api.layout.extendedLimitInfoSize);
  limitBuffer.writeUInt32LE(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, api.layout.limitFlagsOffset);
  api.SetLastError(0);
  const configured = api.SetInformationJobObject(
    handle,
    JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
    limitBuffer,
    limitBuffer.length,
  );
  if (configured === 0) {
    const errCode = api.GetLastError();
    api.CloseHandle(handle);
    throw new Win32JobError(
      'SetInformationJobObject',
      'Failed to configure JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE on Windows Job Object',
      errCode,
    );
  }

  let closed = false;

  const close = (): void => {
    if (closed) {
      return;
    }
    closed = true;
    api.CloseHandle(handle);
  };

  const assignProcess = (pid: number): AssignProcessResult => {
    if (closed) {
      throw new Win32JobError('AssignProcessToJobObject', 'Cannot assign process to a closed Job Object');
    }
    api.SetLastError(0);
    const processHandle = api.OpenProcess(PROCESS_ASSIGN_ACCESS, 0, pid >>> 0);
    if (processHandle === null) {
      const errCode = api.GetLastError();
      // Fast-exiting children produce ERROR_INVALID_PARAMETER (87). Also cross-check live PID state
      // in case an intermediate Win32 call cleared LastError to 0 or the process exited concurrently.
      if (errCode === ERROR_INVALID_PARAMETER || isWin32PidDefinitelyDead(pid)) {
        return 'already_exited';
      }
      throw new Win32JobError('OpenProcess', `Failed to open process ${pid}`, errCode);
    }

    try {
      api.SetLastError(0);
      const assigned = api.AssignProcessToJobObject(handle, processHandle);
      if (assigned !== 0) {
        return 'assigned';
      }
      const errCode = api.GetLastError();
      // If the child exited before assignment completed, Windows may reject AssignProcessToJobObject
      // with ERROR_ACCESS_DENIED (5) while Node still holds the exited process handle.
      if (api.WaitForSingleObject(processHandle, 0) === WAIT_OBJECT_0 || isWin32PidDefinitelyDead(pid)) {
        return 'already_exited';
      }
      throw new Win32JobError('AssignProcessToJobObject', `Failed to assign process ${pid} to Job Object`, errCode);
    } finally {
      api.CloseHandle(processHandle);
    }
  };

  const queryActiveProcesses = (): number => {
    if (closed) {
      return 0;
    }
    const accountingBuffer = Buffer.alloc(api.layout.basicAccountingInfoSize);
    api.SetLastError(0);
    const ok = api.QueryInformationJobObject(
      handle,
      JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION_CLASS,
      accountingBuffer,
      accountingBuffer.length,
      null,
    );
    if (ok === 0) {
      const errCode = api.GetLastError();
      throw new Win32JobError(
        'QueryInformationJobObject',
        'Failed to query JobObjectBasicAccountingInformation',
        errCode,
      );
    }
    return accountingBuffer.readUInt32LE(api.layout.activeProcessesOffset);
  };

  const terminate = (exitCode = 1): void => {
    if (closed) {
      return;
    }
    api.SetLastError(0);
    const ok = api.TerminateJobObject(handle, exitCode >>> 0);
    if (ok === 0) {
      const errCode = api.GetLastError();
      throw new Win32JobError('TerminateJobObject', 'Failed to terminate Windows Job Object', errCode);
    }
  };

  return {
    get isClosed() {
      return closed;
    },
    assignProcess,
    queryActiveProcesses,
    terminate,
    close,
  };
}
