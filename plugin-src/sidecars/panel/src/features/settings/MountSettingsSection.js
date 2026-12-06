/**
 * @fileoverview Host mount, capsule slots and popover-width settings with the real capsule preview.
 */
import { isSameList, hasUnusedOption, createCanvasAddSlot } from './structurePreviewControls.js';
import { h, patchAttr, patchText } from '../../core/domPatch.js';
import { t } from '../../i18n/index.js';
import { getCapsuleMetricOptions } from '../../registries/metricRegistry.js';
import {
  DEFAULT_CONTEXT_AGENT_MODE as DEFAULT_CLIENT_CONTEXT_AGENT_MODE,
  DEFAULT_POPOVER_WIDTH as DEFAULT_CLIENT_POPOVER_WIDTH,
  DEFAULT_TOPBAR_MULTI_SESSION_MODE as DEFAULT_CLIENT_TOPBAR_MULTI_SESSION_MODE,
  DEFAULT_TOPBAR_SLOTS as DEFAULT_CLIENT_TOPBAR_SLOTS,
  MAX_POPOVER_WIDTH as MAX_CLIENT_POPOVER_WIDTH,
  MIN_POPOVER_WIDTH as MIN_CLIENT_POPOVER_WIDTH,
  normalizeContextAgentMode as normalizeClientContextAgentMode,
  normalizePopoverWidth as normalizeClientPopoverWidth,
  normalizePopoverWidthMode as normalizeClientPopoverWidthMode,
  normalizeTopbarMultiSessionMode as normalizeClientTopbarMultiSessionMode,
  normalizeTopbarCapsuleSlots as normalizeClientTopbarSlots,
  normalizeVsCodeMountMode as normalizeClientVsCodeMountMode,
  normalizeWindowMountMode as normalizeClientWindowMountMode,
} from '../../../shared/settings-normalization.mjs';
import { uiStore } from '../../store/uiStore.js';
import { isForceTopbarOverlay, isVsCodeExtensionHost } from '../../../shared/window-bridge-protocol.mjs';
import { BridgeStatusNotice } from '../../components/settings/BridgeStatusNotice.js';
import { applyCanvasSlotSelection } from '../../components/settings/CanvasSlotMenu.js';
import { CollapsibleSection } from '../../components/settings/CollapsibleSection.js';
import { CustomNumberInput } from '../../components/ui/CustomNumberInput.js';
import { CustomSelect } from '../../components/ui/CustomSelect.js';
import { SegmentedControl } from '../../components/ui/SegmentedControl.js';
import { CapsuleBarWidget } from '../../components/widgets/CapsuleBarWidget.js';

function getMountModeOptions() {
  if (isVsCodeExtensionHost()) {
    const lockedTopbar = isForceTopbarOverlay();
    return [
      {
        value: 'composer',
        label: t('settings.str.mountVsCodeComposer'),
        disabled: lockedTopbar,
      },
      { value: 'dual', label: t('settings.str.mountVsCodeTopbar') },
    ];
  }
  return [
    { value: 'dual', label: t('settings.str.mountDual') },
    { value: 'composer', label: t('settings.str.mountComposer') },
    { value: 'sidebar', label: t('settings.str.mountSidebar') },
  ];
}

function getPopoverWidthModeOptions() {
  return [
    { value: 'auto', label: t('settings.str.popoverWidthAuto') },
    { value: 'custom', label: t('settings.str.popoverWidthCustom') },
  ];
}

function getContextAgentModeOptions() {
  return [
    { value: 'main', label: t('settings.str.contextAgentMain') },
    { value: 'auto', label: t('settings.str.contextAgentAuto') },
  ];
}

function getMultiSessionModeOptions() {
  return [
    { value: 'show', label: t('settings.str.show') },
    { value: 'running_only', label: t('settings.str.runningOnly') },
    { value: 'hide', label: t('settings.str.hide') },
  ];
}

export function MountSettingsSection({ canvasMenu, closeCanvasMenu, buildDraftTelemetry, isStructureVisible, persistStructurePatch, onLayoutChange, refreshCliPreview }) {
  let visible = false;
  let latestWindowBridge = null;
  let latestHostPlatform = 'win32';
  let latestQuotas = null;
  let draftWindowMountMode = isVsCodeExtensionHost()
    ? isForceTopbarOverlay()
      ? 'dual'
      : 'composer'
    : 'dual';
  let draftPopoverWidthMode = 'auto';
  let draftPopoverWidth = DEFAULT_CLIENT_POPOVER_WIDTH;
  let draftTopbarMultiSessionMode = DEFAULT_CLIENT_TOPBAR_MULTI_SESSION_MODE;
  let draftContextAgentMode = DEFAULT_CLIENT_CONTEXT_AGENT_MODE;
  let draftTopbarSlots = [...DEFAULT_CLIENT_TOPBAR_SLOTS];
  // --- Pane 1: 挂载与胶囊栏 (`mount`) ---
  function commitTopbarSlots(nextSlots) {
    draftTopbarSlots = normalizeClientTopbarSlots(nextSlots);
    syncMountSectionMeta();
    onLayoutChange?.();
    void persistStructurePatch(mountSection, { topbarCapsuleSlots: draftTopbarSlots });
  }

  function openTopbarSlotMenu(slotIdx, slotKey, anchorEl) {
    const options = getCapsuleMetricOptions({
      quotas: latestQuotas,
      selectedSlots: draftTopbarSlots,
    });
    canvasMenu.open({
      anchorEl,
      mode: 'replace',
      title: t('settings.str.canvasSwitchMetricTitle'),
      currentValue: slotKey,
      items: draftTopbarSlots,
      options,
      canRemove: draftTopbarSlots.length > 1,
      minRemoveHint: t('settings.slot.minReached', { min: 1 }),
      onSelect: (nextVal) => {
        const next = applyCanvasSlotSelection(draftTopbarSlots, slotIdx, nextVal);
        if (next) commitTopbarSlots(next);
      },
      onRemove: () => {
        if (draftTopbarSlots.length <= 1) return;
        commitTopbarSlots(draftTopbarSlots.filter((_, idx) => idx !== slotIdx));
      },
    });
  }

  const capsulePreviewWidget = CapsuleBarWidget({
    onDragStart: closeCanvasMenu,
    onClickSlot: (slotIdx, slotKey, slotEl) => openTopbarSlotMenu(slotIdx, slotKey, slotEl),
    onPreviewSlots: (previewKeys) => {
      draftTopbarSlots = normalizeClientTopbarSlots(previewKeys);
      refreshCliPreview();
    },
    onReorderSlots: commitTopbarSlots,
  });

  const mountAddSlot = createCanvasAddSlot({
    dataTarget: 'topbar-slot',
    onClick: (btnEl) => {
      if (draftTopbarSlots.length >= 5) return;
      const options = getCapsuleMetricOptions({
        quotas: latestQuotas,
        selectedSlots: draftTopbarSlots,
      });
      canvasMenu.open({
        anchorEl: btnEl,
        mode: 'add',
        align: 'center',
        title: t('settings.str.canvasAddCapsuleTitle'),
        items: draftTopbarSlots,
        options,
        onSelect: (nextVal) => {
          if (draftTopbarSlots.length >= 5 || draftTopbarSlots.includes(nextVal)) return;
          commitTopbarSlots([...draftTopbarSlots, nextVal]);
        },
      });
    },
  });

  const mountPreviewCanvas = h('div', { className: 'structure-preview-canvas' }, [
    capsulePreviewWidget.el,
    mountAddSlot.el,
  ]);

  const mountModeLabelEl = h('span', {
    className: 'form-label',
    text: t('settings.str.mountMode'),
  });
  const popoverWidthLabelEl = h('span', {
    className: 'form-label',
    text: t('settings.str.popoverWidthLabel'),
  });
  const multiToggleLabelEl = h('span', {
    className: 'form-label',
    text: t('settings.str.multiToggle'),
  });
  const contextAgentModeLabelEl = h('span', {
    className: 'form-label',
    text: t('settings.str.contextAgentModeLabel'),
  });
  const windowMountSelect = CustomSelect({
    modelValue: draftWindowMountMode,
    icon: 'dock',
    options: getMountModeOptions(),
    onUpdateModelValue: (val) => {
      if (isVsCodeExtensionHost()) {
        if (isForceTopbarOverlay()) {
          draftWindowMountMode = 'dual';
          syncMountSectionMeta();
          return;
        }
        const nextVsMode = normalizeClientVsCodeMountMode(val);
        draftWindowMountMode = nextVsMode;
        syncMountSectionMeta();
        onLayoutChange?.();
        void persistStructurePatch(mountSection, {
          vsCodeMountMode: nextVsMode,
        });
        return;
      }
      const nextMode = normalizeClientWindowMountMode(val);
      draftWindowMountMode = nextMode;
      syncMountSectionMeta();
      onLayoutChange?.();
      void persistStructurePatch(mountSection, {
        windowMountMode: nextMode,
        enableWindowOverlay: nextMode !== 'sidebar',
      });
    },
  });

  const popoverWidthStepper = CustomNumberInput({
    modelValue: draftPopoverWidth,
    min: MIN_CLIENT_POPOVER_WIDTH,
    max: MAX_CLIENT_POPOVER_WIDTH,
    step: 10,
    ariaLabel: t('settings.str.popoverWidthLabel'),
    onUpdateModelValue: (val) => {
      const nextWidth = normalizeClientPopoverWidth(val);
      draftPopoverWidth = nextWidth;
      syncMountSectionMeta();
      onLayoutChange?.();
      void persistStructurePatch(mountSection, {
        popoverWidthMode: draftPopoverWidthMode,
        popoverWidth: draftPopoverWidth,
      });
    },
  });

  const popoverWidthNumWrap = h(
    'span',
    { className: 'settings-number-wrap', hidden: draftPopoverWidthMode !== 'custom' },
    [popoverWidthStepper.el, h('span', { className: 'settings-number-unit', text: 'px' })]
  );

  const popoverWidthModeToggle = SegmentedControl({
    ariaLabel: t('settings.str.popoverWidthLabel'),
    modelValue: draftPopoverWidthMode,
    options: getPopoverWidthModeOptions(),
    onUpdateModelValue: (val) => {
      draftPopoverWidthMode = normalizeClientPopoverWidthMode(val);
      syncMountSectionMeta();
      onLayoutChange?.();
      void persistStructurePatch(mountSection, {
        popoverWidthMode: draftPopoverWidthMode,
        popoverWidth: draftPopoverWidth,
      });
    },
  });

  const multiSessionToggle = SegmentedControl({
    ariaLabel: t('settings.str.multiToggle'),
    modelValue: draftTopbarMultiSessionMode,
    options: getMultiSessionModeOptions(),
    onUpdateModelValue: (val) => {
      const nextMode = normalizeClientTopbarMultiSessionMode(val);
      draftTopbarMultiSessionMode = nextMode;
      syncMountSectionMeta();
      void persistStructurePatch(mountSection, {
        topbarMultiSessionMode: nextMode,
        showTopbarMultiSession: nextMode !== 'hide',
      });
    },
  });

  const contextAgentModeToggle = SegmentedControl({
    ariaLabel: t('settings.str.contextAgentModeLabel'),
    modelValue: draftContextAgentMode,
    options: getContextAgentModeOptions(),
    onUpdateModelValue: (val) => {
      const nextMode = normalizeClientContextAgentMode(val);
      draftContextAgentMode = nextMode;
      uiStore.setState({ ctxInspectorAgentId: nextMode });
      syncMountSectionMeta();
      onLayoutChange?.();
      void persistStructurePatch(mountSection, {
        contextAgentMode: nextMode,
      });
    },
  });

  const mountBridgeNotice = BridgeStatusNotice({});

  const mountSection = CollapsibleSection({
    collapsible: false,
    icon: 'dock',
    title: t('settings.str.mountSection'),
    badgeText: t('settings.str.mountBadge', { count: draftTopbarSlots.length }),
    onReset: () => {
      closeCanvasMenu();
      const vsCodeHost = isVsCodeExtensionHost();
      const forceTopbar = vsCodeHost && isForceTopbarOverlay();
      draftWindowMountMode = vsCodeHost ? (forceTopbar ? 'dual' : 'composer') : 'dual';
      draftPopoverWidthMode = 'auto';
      draftPopoverWidth = DEFAULT_CLIENT_POPOVER_WIDTH;
      popoverWidthStepper.setProps({ modelValue: DEFAULT_CLIENT_POPOVER_WIDTH });
      draftTopbarMultiSessionMode = DEFAULT_CLIENT_TOPBAR_MULTI_SESSION_MODE;
      draftContextAgentMode = DEFAULT_CLIENT_CONTEXT_AGENT_MODE;
      draftTopbarSlots = [...DEFAULT_CLIENT_TOPBAR_SLOTS];
      uiStore.setState({ ctxInspectorAgentId: DEFAULT_CLIENT_CONTEXT_AGENT_MODE });
      syncMountSectionMeta();
      onLayoutChange?.();
      void persistStructurePatch(
        mountSection,
        {
          ...(vsCodeHost
            ? forceTopbar
              ? {}
              : { vsCodeMountMode: 'composer' }
            : { windowMountMode: 'dual', enableWindowOverlay: true }),
          popoverWidthMode: 'auto',
          popoverWidth: DEFAULT_CLIENT_POPOVER_WIDTH,
          topbarMultiSessionMode: DEFAULT_CLIENT_TOPBAR_MULTI_SESSION_MODE,
          showTopbarMultiSession: true,
          contextAgentMode: DEFAULT_CLIENT_CONTEXT_AGENT_MODE,
          topbarCapsuleSlots: [...DEFAULT_CLIENT_TOPBAR_SLOTS],
        },
        'settings.resetDone'
      );
    },
    children: [
      mountPreviewCanvas,
      h('div', { className: 'settings-divider' }),
      h('div', { className: 'form-row' }, [mountModeLabelEl, windowMountSelect.el]),
      mountBridgeNotice.el,
      h('div', { className: 'settings-inline-row' }, [
        popoverWidthLabelEl,
        h('div', { className: 'settings-inline-controls' }, [
          popoverWidthModeToggle.el,
          popoverWidthNumWrap,
        ]),
      ]),
      h('div', { className: 'settings-inline-row' }, [
        multiToggleLabelEl,
        multiSessionToggle.el,
      ]),
      h('div', { className: 'settings-inline-row' }, [
        contextAgentModeLabelEl,
        contextAgentModeToggle.el,
      ]),
    ],
  });

  function refreshMountPreview() {
    if (!isStructureVisible() || !visible) return;
    const mockData = buildDraftTelemetry();
    capsulePreviewWidget.refs.update({ data: mockData });
    refreshCliPreview(mockData);
  }

  function syncMountSectionMeta() {
    const vsCodeHost = isVsCodeExtensionHost();
    const forceTopbar = vsCodeHost && isForceTopbarOverlay();
    const effectiveDraftMountMode = forceTopbar ? 'dual' : draftWindowMountMode;
    windowMountSelect.setProps({
      modelValue: effectiveDraftMountMode,
      options: getMountModeOptions(),
    });
    mountBridgeNotice.refs.update({
      visible: !vsCodeHost && draftWindowMountMode !== 'sidebar',
      windowBridge: latestWindowBridge,
      hostPlatform: latestHostPlatform,
    });
    popoverWidthModeToggle.setProps({
      modelValue: draftPopoverWidthMode,
      options: getPopoverWidthModeOptions(),
    });
    patchAttr(popoverWidthNumWrap, 'hidden', draftPopoverWidthMode !== 'custom');
    if (document?.activeElement !== popoverWidthStepper.refs.textField) {
      popoverWidthStepper.setProps({
        modelValue: draftPopoverWidth,
        ariaLabel: t('settings.str.popoverWidthLabel'),
      });
    }
    multiSessionToggle.setProps({
      modelValue: draftTopbarMultiSessionMode,
      options: getMultiSessionModeOptions(),
      ariaLabel: t('settings.str.multiToggle'),
    });
    contextAgentModeToggle.setProps({
      modelValue: draftContextAgentMode,
      options: getContextAgentModeOptions(),
      ariaLabel: t('settings.str.contextAgentModeLabel'),
    });
    const capsuleOptions = getCapsuleMetricOptions({
      quotas: latestQuotas,
      selectedSlots: draftTopbarSlots,
    });
    mountAddSlot.setState({
      visible:
        draftTopbarSlots.length < 5 && hasUnusedOption(draftTopbarSlots, capsuleOptions),
      ariaLabel: t('settings.str.addCapsuleSlot', { count: draftTopbarSlots.length, max: 5 }),
    });
    mountSection.refs.setBadge(
      t('settings.str.mountBadge', { count: draftTopbarSlots.length })
    );
    const expectedDefaultMount = vsCodeHost ? (forceTopbar ? 'dual' : 'composer') : 'dual';
    const isDefault =
      effectiveDraftMountMode === expectedDefaultMount &&
      draftPopoverWidthMode === 'auto' &&
      draftPopoverWidth === DEFAULT_CLIENT_POPOVER_WIDTH &&
      draftTopbarMultiSessionMode === DEFAULT_CLIENT_TOPBAR_MULTI_SESSION_MODE &&
      draftContextAgentMode === DEFAULT_CLIENT_CONTEXT_AGENT_MODE &&
      isSameList(draftTopbarSlots, DEFAULT_CLIENT_TOPBAR_SLOTS);
    mountSection.refs.setResetDisabled(isDefault);
    refreshMountPreview();
  }

  function getDraftSettings() {
    const vsCodeHost = isVsCodeExtensionHost();
    return {
      ...(vsCodeHost ? { vsCodeMountMode: normalizeClientVsCodeMountMode(draftWindowMountMode) }
        : { windowMountMode: draftWindowMountMode, enableWindowOverlay: draftWindowMountMode !== 'sidebar' }),
      popoverWidthMode: draftPopoverWidthMode, popoverWidth: draftPopoverWidth,
      topbarMultiSessionMode: draftTopbarMultiSessionMode, showTopbarMultiSession: draftTopbarMultiSessionMode !== 'hide',
      contextAgentMode: draftContextAgentMode, topbarCapsuleSlots: draftTopbarSlots,
    };
  }

  function renderSettings(settings, { windowBridge, hostPlatform, quotas }) {
    latestWindowBridge = windowBridge;
    latestHostPlatform = hostPlatform;
    latestQuotas = quotas;
    draftWindowMountMode = isVsCodeExtensionHost()
      ? isForceTopbarOverlay()
        ? 'dual'
        : normalizeClientVsCodeMountMode(settings.vsCodeMountMode)
      : normalizeClientWindowMountMode(
          settings.windowMountMode,
          settings.enableWindowOverlay
        );
    draftPopoverWidthMode = normalizeClientPopoverWidthMode(settings.popoverWidthMode);
    draftPopoverWidth = normalizeClientPopoverWidth(settings.popoverWidth);
    draftTopbarMultiSessionMode = normalizeClientTopbarMultiSessionMode(
      settings.topbarMultiSessionMode,
      settings.showTopbarMultiSession
    );
    draftContextAgentMode = normalizeClientContextAgentMode(settings.contextAgentMode);
    draftTopbarSlots = normalizeClientTopbarSlots(settings.topbarCapsuleSlots);
  }

  function refreshLabels() {
    mountSection.refs.setTitle(t('settings.str.mountSection'));
    mountSection.refs.setResetLabel(t('settings.resetBtn'));
    patchText(mountModeLabelEl, t('settings.str.mountMode'));
    patchText(popoverWidthLabelEl, t('settings.str.popoverWidthLabel'));
    popoverWidthStepper.setProps({ ariaLabel: t('settings.str.popoverWidthLabel') });
    patchText(multiToggleLabelEl, t('settings.str.multiToggle'));
    patchText(contextAgentModeLabelEl, t('settings.str.contextAgentModeLabel'));
  }

  function setVisible(next) {
    visible = next;
    patchAttr(mountSection.el, 'hidden', !next);
  }

  function destroy() {
    mountBridgeNotice.destroy();
    capsulePreviewWidget.destroy();
    windowMountSelect.destroy();
    popoverWidthStepper.destroy();
    popoverWidthModeToggle.destroy();
    multiSessionToggle.destroy();
    contextAgentModeToggle.destroy();
    mountSection.destroy();
  }

  return { el: mountSection.el, section: mountSection, getDraftSettings, renderSettings, refreshLabels, setVisible, destroy,
    sync: syncMountSectionMeta, refreshPreview: refreshMountPreview,
    refs: { capsulePreviewWidget, mountAddSlot, mountBridgeNotice, windowMountSelect, multiSessionToggle, contextAgentModeToggle } };
}
