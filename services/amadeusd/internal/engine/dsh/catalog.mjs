import { renameSync, writeFileSync } from 'node:fs';

export function apply(ctx) {
  ctx.get('appReady').onReady(() => void publishCatalog(ctx));
}

async function publishCatalog(ctx) {
  const filename = process.env.AMADEUS_DSH_CATALOG_FILE;
  try {
    const llm = ctx.get('llm');
    const selection = ctx.get('agentDefaultModel')?.currentSelection();
    const providers = llm.listProviders();
    const provider =
      process.env.AMADEUS_DSH_CATALOG_PROVIDER ||
      selection?.provider ||
      providers.find(({ id }) => id === 'deepseek-official')?.id ||
      providers[0]?.id;
    const defaultModel = selection?.provider === provider ? selection?.model : undefined;
    const advertised = provider ? await llm.listModels(provider).catch(() => []) : [];
    const models = await Promise.all(
      advertised.map(async ({ id }) => {
        try {
          const info = await llm.resolveModelInfo(provider, id);
          return { id, reasoningEfforts: info.reasoning?.efforts?.map((effort) => effort.id) ?? [] };
        } catch {
          return null;
        }
      }),
    );
    writeFileSync(filename + '.tmp', JSON.stringify({ provider, models: models.filter(Boolean), defaultModel }), {
      flag: 'wx',
      mode: 0o600,
    });
    renameSync(filename + '.tmp', filename);
  } catch {
    ctx.get('appExit')(1);
  }
}
