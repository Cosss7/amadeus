import { useEffect, useState } from 'react';
import { api, type DeliveryView } from './api.ts';
import './delivery.css';

export function Delivery({ delivery, projectId, runId }: { delivery: DeliveryView; projectId: string; runId: string }) {
  return (
    <section className="delivery" aria-label="交付内容">
      {delivery.diagnostic && (
        <p className="banner error" role="alert">
          {delivery.diagnostic}
        </p>
      )}
      <details className="delivery-diff">
        <summary>查看改动</summary>
        {delivery.diff ? (
          <>
            <div className="delivery-actions">
              <a
                href={`data:text/x-diff;charset=utf-8,${encodeURIComponent(delivery.diff)}`}
                download={`${runId}.patch`}
              >
                下载补丁
              </a>
            </div>
            <pre tabIndex={0} aria-label="代码差异">
              {delivery.diff}
            </pre>
          </>
        ) : (
          <p className="muted">本次没有文件改动。</p>
        )}
      </details>
      {(delivery.artifacts ?? []).map((artifact) => {
        const url = api.deliveryArtifactURL(projectId, runId, artifact.name);
        const mediaType = artifact.mediaType.split(';')[0]?.trim().toLowerCase();
        if (mediaType === 'image/png' || mediaType === 'image/jpeg') {
          return (
            <figure key={artifact.name} className="delivery-image">
              <a href={url} target="_blank" rel="noreferrer">
                <img src={url} alt={artifact.name} loading="lazy" />
              </a>
              <figcaption>{artifact.name}</figcaption>
            </figure>
          );
        }
        if (mediaType?.startsWith('text/')) {
          return (
            <details key={artifact.name} className="delivery-text" open={artifact.name === 'validation.txt'}>
              <summary>{artifact.name}</summary>
              <div className="delivery-actions">
                <a href={url} download={artifact.name}>
                  下载
                </a>
              </div>
              <ArtifactText url={url} />
            </details>
          );
        }
        return (
          <a key={artifact.name} href={url} download={artifact.name}>
            {artifact.name}
          </a>
        );
      })}
    </section>
  );
}

function ArtifactText({ url }: { url: string }) {
  const [content, setContent] = useState<{ url: string; text?: string; error?: string } | null>(null);
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    void fetch(url, { signal: controller.signal, cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok) throw new Error(`无法读取交付文件（${response.status}）`);
        return response.text();
      })
      .then((text) => {
        if (active) setContent({ url, text });
      })
      .catch((cause: unknown) => {
        if (active) setContent({ url, error: cause instanceof Error ? cause.message : '无法读取交付文件' });
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [url]);

  if (content?.url !== url)
    return (
      <p className="muted" role="status">
        正在加载…
      </p>
    );
  if (content.error)
    return (
      <p className="banner error" role="alert">
        {content.error}
      </p>
    );
  return <pre tabIndex={0}>{content.text}</pre>;
}
