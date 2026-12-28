/**
 * Slash commands registered via OpenCode v2 `ctx.command.transform`:
 *   - /ms
 *   - /model-scheduler
 */

export async function registerOpencodeCommands(ctx, service, { ensureConsoleUrl } = {}) {
  const handler = async (invocation) => {
    const info = ensureConsoleUrl ? await ensureConsoleUrl({ openBrowser: false }) : { url: '' };
    const summaryRes = await service.getRoutingSummary();
    const lines = [
      `Model Scheduler v${service.pluginVersion}`,
      info.url ? `Console URL: ${info.url}` : 'Console URL unavailable.',
      '',
      String(summaryRes?.text || ''),
    ];
    if (invocation?.sessionID && typeof ctx?.session?.synthetic === 'function') {
      await ctx.session.synthetic({
        sessionID: invocation.sessionID,
        text: lines.join('\n'),
      });
    }
  };

  const registration = await ctx.command.transform((editor) => {
    editor.add({
      name: 'ms',
      description: 'Open Model Scheduler console URL and routing summary.',
      execute: handler,
    });
    editor.add({
      name: 'model-scheduler',
      description: 'Open Model Scheduler console URL and routing summary.',
      execute: handler,
    });
  });

  return registration;
}
