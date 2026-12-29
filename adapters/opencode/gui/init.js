/**
 * OpenCode Desktop GUI extension (Contract 1.22, ES2021 CommonJS).
 * Registers a titlebar pill, command palette entry, and wide side panel.
 * Embeds the live 9-tab console via isolated `Embeds` when available,
 * and falls back cleanly to a native summary view otherwise.
 */

'use strict';

module.exports = {
  defineWindow: function (ctx) {
    var Server = ctx.GetService('Server');
    var Embeds = ctx.GetService('Embeds');
    var I18n = ctx.GetService('I18n');
    var Toast = ctx.GetService('Toast');
    var changed = ctx.CreateSignal();

    var state = {
      status: 'idle',
      url: '',
      port: 0,
      version: '3.3.2',
      triggerMode: 'keywords',
      activeRunsCount: 0,
      summaryText: '',
      error: '',
      embedId: '',
      embedPort: 0,
      embedCreating: false,
      attempt: 0,
    };

    function t(key) {
      if (I18n && typeof I18n.T === 'function') {
        var val = I18n.T(key);
        if (val) return val;
      }
      return key;
    }

    if (I18n && I18n.Changed && typeof I18n.Changed.Connect === 'function') {
      I18n.Changed.Connect(function () {
        changed.Fire();
      });
    }

    function ensureEmbed(url, port, forceNavigate) {
      if (!Embeds || typeof Embeds.Available !== 'function' || !Embeds.Available()) {
        return;
      }
      if (state.embedId) {
        if (!forceNavigate && state.embedPort && port && state.embedPort === port) {
          return;
        }
        if (typeof Embeds.Navigate === 'function') {
          try {
            Embeds.Navigate(state.embedId, url);
            state.embedPort = port || 0;
            return;
          } catch (e) {
            state.embedId = '';
            state.embedPort = 0;
          }
        }
      }
      if (state.embedCreating) return;
      state.embedCreating = true;
      Embeds.CreateAsync({ url: url, title: t('title') }).then(
        function (id) {
          state.embedCreating = false;
          state.embedId = id || '';
          state.embedPort = state.embedId ? port || 0 : 0;
          changed.Fire();
        },
        function () {
          state.embedCreating = false;
          state.embedId = '';
          state.embedPort = 0;
          changed.Fire();
        },
      );
    }

    function refresh(forceNavigate) {
      var attempt = state.attempt + 1;
      state.attempt = attempt;
      if (!Server || typeof Server.IsLive !== 'function' || !Server.IsLive()) {
        state.status = 'offline';
        state.error = t('offline');
        changed.Fire();
        return;
      }
      state.status = 'loading';
      state.error = '';
      changed.Fire();

      Server.RpcAsync('model-scheduler', 'console_info', {}).then(
        function (res) {
          if (state.attempt !== attempt) return;
          if (!res || !res.ok || !res.json) {
            state.status = 'error';
            state.error = (res && res.error) || t('load_failed');
            changed.Fire();
            return;
          }
          var info = res.json;
          state.status = 'ready';
          state.url = String(info.url || '');
          state.port = Number(info.port || 0);
          state.version = String(info.version || '3.3.2');
          state.triggerMode = String(info.triggerMode || 'keywords');
          state.activeRunsCount = Number(info.activeRunsCount || 0);
          if (state.url) ensureEmbed(state.url, state.port, Boolean(forceNavigate));
          changed.Fire();
        },
        function (err) {
          if (state.attempt !== attempt) return;
          state.status = 'error';
          state.error = (err && err.message) || t('load_failed');
          changed.Fire();
        },
      );

      Server.RpcAsync('model-scheduler', 'routing_summary', {}).then(
        function (res) {
          if (state.attempt !== attempt) return;
          if (res && res.ok && res.json && res.json.text) {
            state.summaryText = String(res.json.text);
            changed.Fire();
          }
        },
        function () {},
      );
    }

    function openInBrowser() {
      if (!Server || typeof Server.RpcAsync !== 'function') return;
      Server.RpcAsync('model-scheduler', 'console_open', { openBrowser: true }).then(
        function (res) {
          if (res && res.ok && res.json && res.json.url && Toast && typeof Toast.Show === 'function') {
            Toast.Show({ message: t('opened_browser'), variant: 'success' });
          }
        },
        function () {},
      );
    }

    ctx.AddTitlebarItem({
      id: 'status',
      show: function () {
        changed.Version();
        return {
          label: t('title'),
          detail: state.activeRunsCount > 0 ? String(state.activeRunsCount) : undefined,
        };
      },
      run: function () {
        if (state.status !== 'ready' || !state.embedId) {
          refresh(false);
        }
        if (ctx.OpenPanel) ctx.OpenPanel('console');
      },
    });

    ctx.AddCommand({
      id: 'open-console',
      title: t('open_console'),
      run: function () {
        if (state.status !== 'ready' || !state.embedId) {
          refresh(false);
        }
        if (ctx.OpenPanel) ctx.OpenPanel('console');
      },
    });

    ctx.AddPanel({
      id: 'console',
      title: t('title'),
      description: t('description'),
      wide: true,
      width: 760,
      render: function (view) {
        var ui = view.ui;
        var key = 'ms-' + String(changed.Version());
        if (state.status === 'idle') {
          state.status = 'loading';
          Promise.resolve().then(function () {
            refresh(false);
          });
        }
        return view.Memo(key, function () {
          if (
            state.status === 'ready' &&
            state.embedId &&
            Embeds &&
            typeof Embeds.Available === 'function' &&
            Embeds.Available()
          ) {
            return ui.stack({
              direction: 'vertical',
              grow: 1,
              children: [
                ui.embed({ id: state.embedId, grow: 1, label: t('title') }),
              ],
            });
          }

          var children = [
            ui.text(t('title') + ' v' + state.version),
            ui.text(t('mode_label') + ': ' + state.triggerMode),
          ];
          if (state.error) {
            children.push(ui.text(state.error));
          }
          if (state.summaryText) {
            children.push(ui.text(state.summaryText));
          }
          children.push(
            ui.stack({
              direction: 'horizontal',
              gap: 8,
              children: [
                ui.button({
                  label: t('refresh'),
                  onClick: function () {
                    refresh(true);
                  },
                }),
                ui.button({ label: t('open_browser'), onClick: openInBrowser }),
              ],
            }),
          );
          return ui.stack({
            direction: 'vertical',
            pad: 12,
            gap: 10,
            grow: 1,
            children: children,
          });
        });
      },
    });
  },
};
