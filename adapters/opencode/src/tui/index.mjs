/**
 * OpenCode v2 TUI Plugin entrypoint (`opencode-model-scheduler` -> `./dist/tui.js`).
 * Pure JS (zero JSX / OpenTUI peer deps required).
 * Registers global slash commands `/ms` and `/model-scheduler` backed by typed server RPC.
 */

import { resolveRpcContract } from '#opencode/host/rpc-contract.mjs';

export async function runSchedulerMenu(context, rpcClient) {
  const options = [
    {
      title: 'Open Visual Console',
      value: 'open_console',
      description: 'Launch the 9-tab Model Scheduler console in your browser',
    },
    {
      title: 'Routing Summary',
      value: 'routing_summary',
      description: 'Inspect priority queues, providers, and cached quota status',
    },
    {
      title: 'Toggle Trigger Mode',
      value: 'toggle_mode',
      description: 'Switch between keyword trigger mode and global mode',
    },
  ];

  const choice = await context.ui.dialog.select({
    title: 'Model Scheduler',
    options,
  });

  if (!choice) return;

  if (choice === 'open_console') {
    const res = await rpcClient.console_open({ openBrowser: true });
    if (res?.ok && res.url) {
      context.ui.toast.show({
        title: 'Model Scheduler',
        message: res.opened
          ? `Console opened: ${res.url}`
          : `Console ready: ${res.url}`,
        variant: 'success',
        duration: 5000,
      });
    } else {
      context.ui.toast.show({
        title: 'Model Scheduler',
        message: res?.message || 'Unable to start Model Scheduler console.',
        variant: 'error',
        duration: 5000,
      });
    }
    return;
  }

  if (choice === 'routing_summary') {
    const res = await rpcClient.routing_summary({});
    await context.ui.dialog.alert({
      title: 'Model Scheduler — Routing Summary',
      message: String(res?.text || 'No routing summary available.'),
    });
    return;
  }

  if (choice === 'toggle_mode') {
    const info = await rpcClient.console_info({});
    const nextMode = info?.triggerMode === 'global' ? 'keywords' : 'global';
    const res = await rpcClient.set_trigger_mode({ mode: nextMode });
    context.ui.toast.show({
      title: 'Model Scheduler',
      message: res?.ok
        ? `Trigger mode switched to: ${res.triggerMode}`
        : `Failed to switch trigger mode: ${res?.error || 'unknown error'}`,
      variant: res?.ok ? 'success' : 'error',
      duration: 4000,
    });
  }
}

export const ModelSchedulerTuiPlugin = {
  id: 'model-scheduler.tui',
  async setup(context) {
    const contract = await resolveRpcContract();
    const rpcClient = context?.client?.rpc?.(contract);
    if (!rpcClient) return;

    const handleTrigger = () => {
      void runSchedulerMenu(context, rpcClient).catch((err) => {
        context?.ui?.toast?.show?.({
          title: 'Model Scheduler',
          message: err?.message || 'Action failed',
          variant: 'error',
          duration: 4000,
        });
      });
    };

    const unregister = context?.keymap?.layer?.(() => ({
      mode: 'global',
      commands: [
        {
          id: 'model-scheduler.open',
          title: 'Model Scheduler',
          slash: { name: 'ms' },
          run: handleTrigger,
        },
        {
          id: 'model-scheduler.console',
          title: 'Model Scheduler Console',
          slash: { name: 'model-scheduler' },
          run: handleTrigger,
        },
      ],
    }));

    return () => {
      if (typeof unregister === 'function') unregister();
    };
  },
};

export default ModelSchedulerTuiPlugin;
