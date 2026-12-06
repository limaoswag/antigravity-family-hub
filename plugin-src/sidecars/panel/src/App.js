/**
 * @fileoverview Root Application Shell (App.js).
 * Combines the compact dual-layer header (TopSessionHeader + TopLongPillNav)
 * and single-viewport functional views.
 */

import { AppToast } from './components/ui/AppToast.js';
import { defineComponent } from './core/component.js';
import { h, patchAttr } from './core/domPatch.js';
import { isWindowOverlayMode } from './core/httpClient.js';
import { i18nStore } from './i18n/index.js';
import {
  isContextWindowFeatureActive,
  normalizeWindowMountMode as normalizeClientWindowMountMode,
} from '../shared/settings-normalization.mjs';
import { fetchTelemetry } from './store/telemetryActions.js';
import { getDefaultCtxInspectorAgentId, resolveScopedConversation } from './domain/telemetrySelectors.js';
import { telemetryStore } from './store/telemetryState.js';
import { dismissUiToast, getViewTabs, uiStore } from './store/uiStore.js';
import { BridgeStatusNotice } from './components/settings/BridgeStatusNotice.js';
import { TopSessionHeader } from './components/layout/TopSessionHeader.js';
import { TopLongPillNav } from './components/ui/TopLongPillNav.js';
import { LiveOverviewView } from './views/LiveOverviewView.js';
import { ConsumptionView } from './views/ConsumptionView.js';
import { StepsDetailView } from './views/StepsDetailView.js';
import { SettingsView } from './views/SettingsView.js';

const APP_VIEW_SHORTCUT_MAP = Object.freeze({
  1: 'overview',
  2: 'consumption',
  3: 'steps',
  4: 'settings',
});

function isEditableKeyTarget(e) {
  const path = typeof e?.composedPath === 'function' ? e.composedPath() : null;
  const target = (Array.isArray(path) && path[0]) || e?.target;
  if (!target || typeof target !== 'object') return false;
  const tag = String(target.tagName || '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (target.isContentEditable) return true;
  if (typeof target.getAttribute === 'function') {
    const ce = target.getAttribute('contenteditable');
    if (ce === '' || ce === 'true') return true;
  }
  return false;
}

export const App = defineComponent({
  name: 'App',
  setup({ getProps, onCleanup }) {
    const onLayoutChange =
      typeof getProps?.()?.onLayoutChange === 'function' ? getProps().onLayoutChange : null;
    const sessionHeader = TopSessionHeader();
    const topPillNav = TopLongPillNav({
      modelValue: uiStore.getState().activeView,
      items: getViewTabs(),
      onUpdateModelValue: (nextView) => {
        uiStore.setState({ activeView: nextView });
      },
    });

    const overviewView = LiveOverviewView();
    const consumptionView = ConsumptionView();
    const stepsView = StepsDetailView({ onLayoutChange });
    const settingsView = SettingsView();

    const globalBridgeNotice = BridgeStatusNotice({
      dismissible: true,
    });
    const bannerSlotEl = h('div', { className: 'app-bridge-banner-slot', hidden: true }, [
      globalBridgeNotice.el,
    ]);

    function syncGlobalBridgeBanner() {
      const activeView = uiStore.getState().activeView;
      const telemetry = telemetryStore.getState().telemetry;
      const settings = telemetry?.settings;
      const mountMode = settings
        ? normalizeClientWindowMountMode(settings.windowMountMode, settings.enableWindowOverlay)
        : 'sidebar';
      const hasCtxOverrides = Boolean(
        isContextWindowFeatureActive(settings) &&
          settings?.contextWindowMainEnabled !== false &&
          settings?.modelContextWindows &&
          Object.keys(settings.modelContextWindows).length > 0
      );
      const shouldOfferGlobal =
        !isWindowOverlayMode() &&
        activeView !== 'settings' &&
        (mountMode !== 'sidebar' || hasCtxOverrides);
      globalBridgeNotice.refs.update({
        visible: shouldOfferGlobal,
        contextMode: mountMode === 'sidebar' && hasCtxOverrides,
        windowBridge: telemetry?.windowBridge || null,
        hostPlatform: telemetry?.hostPlatform || 'win32',
      });
      patchAttr(bannerSlotEl, 'hidden', globalBridgeNotice.el.hasAttribute('hidden'));
    }

    const viewMap = {
      overview: overviewView.el,
      consumption: consumptionView.el,
      steps: stepsView.el,
      settings: settingsView.el,
    };

    const stageEl = h('div', { className: 'viewport-stage' }, [
      overviewView.el,
      consumptionView.el,
      stepsView.el,
      settingsView.el,
    ]);

    const toastComponent = AppToast({ onDismiss: dismissUiToast });
    const toastEl = toastComponent.el;
    const toastActionBtn = toastComponent.refs.toastActionBtn;
    const syncToastState = (toast) => toastComponent.setProps({ toast });

    const shellEl = h(
      'main',
      {
        className: 'app-shell',
        tabIndex: -1,
        onKeydown: (e) => {
          if (!e || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
          if (isEditableKeyTarget(e)) return;
          const key = String(e.key || '');
          const mappedView = APP_VIEW_SHORTCUT_MAP[key];
          if (mappedView) {
            e.preventDefault();
            if (uiStore.getState().activeView !== mappedView) {
              uiStore.setState({ activeView: mappedView });
            }
            return;
          }
          if (key === 'r' || key === 'R') {
            e.preventDefault();
            void fetchTelemetry({ force: true });
            return;
          }
          if (key === '/') {
            e.preventDefault();
            sessionHeader.refs?.convSelect?.openAndFocusSearch?.();
          }
        },
      },
      [
        h('div', { className: 'top-deck' }, [sessionHeader.el, topPillNav.el]),
        bannerSlotEl,
        stageEl,
        toastEl,
      ]
    );

    function syncStepsBadge() {
      const uiSt = uiStore.getState();
      const scopeForBadge = uiSt.activeView === 'steps' ? uiSt.selectedAgentScope : 'all';
      const { scopedConv } = resolveScopedConversation(
        telemetryStore.getState().telemetry,
        scopeForBadge,
        uiSt.ctxInspectorAgentId
      );
      const stepCount = scopedConv?.stepCount ?? 0;
      topPillNav.setProps({
        items: getViewTabs().map((tabItem) =>
          tabItem.value === 'steps'
            ? { ...tabItem, badge: stepCount > 0 ? stepCount : '' }
            : tabItem
        ),
      });
    }

    const unsubUi = uiStore.subscribe(
      (st) => st.activeView,
      (activeView) => {
        topPillNav.setValue(activeView);
        for (const [key, paneEl] of Object.entries(viewMap)) {
          patchAttr(paneEl, 'hidden', key !== activeView);
        }
        if (activeView === 'overview') {
          overviewView.refs?.viewScrollbar?.refresh();
        } else if (activeView === 'consumption') {
          consumptionView.refs?.viewScrollbar?.refresh();
        } else if (activeView === 'steps') {
          stepsView.refs?.refreshStepTableViewport?.();
          stepsView.refs?.stepsScroll?.refresh();
          stepsView.refs?.modelsScroll?.refresh();
        } else if (activeView === 'settings') {
          settingsView.refs?.viewScrollbar?.refresh();
        }
        syncStepsBadge();
        syncGlobalBridgeBanner();
      }
    );

    let syncedSettingsCtxMode = null;

    function syncContextAgentModeFromSettings(settings) {
      if (!settings || typeof settings !== 'object') return;
      const nextMode = getDefaultCtxInspectorAgentId(settings);
      if (nextMode === syncedSettingsCtxMode) return;
      const prevSynced = syncedSettingsCtxMode;
      syncedSettingsCtxMode = nextMode;
      const curCtx = uiStore.getState().ctxInspectorAgentId;
      if (prevSynced !== null || curCtx === 'main' || curCtx === 'auto') {
        if (curCtx !== nextMode) {
          uiStore.setState({ ctxInspectorAgentId: nextMode });
        }
      }
    }

    syncContextAgentModeFromSettings(telemetryStore.getState().telemetry?.settings);

    const unsubStepCount = telemetryStore.subscribe(
      (st) => ({
        stepCount: st.telemetry?.activeConversation?.stepCount ?? 0,
        totalStepsAllAgents: st.telemetry?.activeConversation?.totalStepsAllAgents ?? 0,
        subagentCount: st.telemetry?.activeConversation?.subagentCount ?? 0,
        windowMountMode: st.telemetry?.settings?.windowMountMode,
        enableWindowOverlay: st.telemetry?.settings?.enableWindowOverlay,
        contextAgentMode: st.telemetry?.settings?.contextAgentMode,
        developerModeEnabled: st.telemetry?.settings?.developerModeEnabled,
        riskyFeaturesEnabled: st.telemetry?.settings?.riskyFeaturesEnabled,
        contextWindowRiskAccepted: st.telemetry?.settings?.contextWindowRiskAccepted,
        contextWindowMainEnabled: st.telemetry?.settings?.contextWindowMainEnabled,
        modelContextWindows: st.telemetry?.settings?.modelContextWindows,
        windowBridge: st.telemetry?.windowBridge,
        hostPlatform: st.telemetry?.hostPlatform,
      }),
      () => {
        syncContextAgentModeFromSettings(telemetryStore.getState().telemetry?.settings);
        syncStepsBadge();
        syncGlobalBridgeBanner();
      }
    );

    const unsubScopeBadge = uiStore.subscribe(
      (st) => st.selectedAgentScope,
      () => syncStepsBadge()
    );

    const unsubToast = uiStore.subscribe(
      (st) => st.toast,
      (toast) => syncToastState(toast)
    );
    syncToastState(uiStore.getState().toast);

    const unsubI18n = i18nStore.subscribe(
      (st) => st.locale,
      () => {
        syncStepsBadge();
        globalBridgeNotice.refs.refreshLabels();
        patchAttr(bannerSlotEl, 'hidden', globalBridgeNotice.el.hasAttribute('hidden'));
      }
    );

    onCleanup(() => {
      toastComponent.destroy();
      unsubUi();
      unsubStepCount();
      unsubScopeBadge();
      unsubToast();
      unsubI18n();
      globalBridgeNotice.destroy();
      sessionHeader.destroy();
      topPillNav.destroy();
      overviewView.destroy();
      consumptionView.destroy();
      stepsView.destroy();
      settingsView.destroy();
    });

    return {
      el: shellEl,
      refs: {
        sessionHeader,
        topPillNav,
        globalBridgeNotice,
        toastEl,
        toastActionBtn,
        overviewView,
        consumptionView,
        stepsView,
        settingsView,
      },
    };
  },
});
