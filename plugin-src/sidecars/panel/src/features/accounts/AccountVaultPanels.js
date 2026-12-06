/**
 * @fileoverview Account unlock, password-management and credential-import panels.
 */
import { h, patchAttr, patchClasses, patchText } from '../../core/domPatch.js';
import { createSvgIcon } from '../../icons/SvgIcon.js';
import { t } from '../../i18n/index.js';
import { SegmentedControl } from '../../components/ui/SegmentedControl.js';

const key = (name) => `settings.account.${name}`;

function getPwdModeOptions() {
  return [
    { value: 'change', label: t(key('pwdTabChange')) },
    { value: 'disable', label: t(key('pwdTabDisable')) },
  ];
}

export function createAccountVaultPanels({ state, getView, actions }) {
  const { onForgotToggle, onPasswordModeChange, submitUnlock, submitPasswordDrawer, importCredential, armOrRunConfirm, request } = actions;
  // Locked Vault Notice (reusing `.settings-bridge-notice`)
  const unlockHintLabel = h('span', { className: 'settings-bridge-title' });
  const forgotToggleBtn = h('button', {
    type: 'button',
    className: 'btn-ghost-sm settings-account-forgot-btn',
    onClick: onForgotToggle,
  });
  const unlockInput = h('input', {
    type: 'password',
    className: 'settings-text-input account-import-input settings-account-unlock-input',
    autocomplete: 'off',
    spellcheck: 'false',
    maxlength: 128,
  });
  const unlockSubmitBtn = h('button', {
    type: 'submit',
    className: 'btn-primary settings-account-unlock-submit',
  });
  const unlockForm = h(
    'form',
    {
      className: 'account-import-row',
      autocomplete: 'off',
      onSubmit: submitUnlock,
    },
    [unlockInput, unlockSubmitBtn]
  );
  const resetHintEl = h('p', { className: 'settings-bridge-desc', hidden: true });
  const resetVaultBtn = h('button', {
    type: 'button',
    className: 'btn-secondary btn-danger-confirm settings-account-reset-vault',
    hidden: true,
    onClick: () => {
      armOrRunConfirm('resetVault', 'vault', () => {
        void request('resetVault', { confirmReset: 'RESET' });
      });
    },
  });
  const unlockBox = h(
    'div',
    { className: 'settings-bridge-notice settings-account-unlock-box', hidden: true },
    [
      h('div', { className: 'settings-bridge-head' }, [
        h('span', { className: 'settings-bridge-head-main' }, [
          createSvgIcon('lock', { size: 13, className: 'settings-bridge-icon' }),
          unlockHintLabel,
        ]),
        forgotToggleBtn,
      ]),
      unlockForm,
      resetHintEl,
      h('div', { className: 'settings-bridge-actions', hidden: true }, [resetVaultBtn]),
    ]
  );
  const resetActionsWrap = resetVaultBtn.parentElement;

  // Passphrase Setup / Manage Drawer (reusing `SegmentedControl`!)
  const pwdModeSegment = SegmentedControl({
    ariaLabel: t(key('pwdBtnManage')),
    modelValue: getView().pwdManageMode,
    options: getPwdModeOptions(),
    onUpdateModelValue: onPasswordModeChange,
  });
  const pwdCurrentInput = h('input', {
    type: 'password',
    className: 'settings-text-input account-import-input settings-account-pwd-current',
    autocomplete: 'off',
    spellcheck: 'false',
    maxlength: 128,
    hidden: true,
  });
  const pwdNewInput = h('input', {
    type: 'password',
    className: 'settings-text-input account-import-input settings-account-pwd-new',
    autocomplete: 'off',
    spellcheck: 'false',
    maxlength: 128,
  });
  const pwdConfirmInput = h('input', {
    type: 'password',
    className: 'settings-text-input account-import-input settings-account-pwd-confirm',
    autocomplete: 'off',
    spellcheck: 'false',
    maxlength: 128,
  });
  const pwdSubmitBtn = h('button', {
    type: 'submit',
    className: 'btn-primary settings-account-pwd-submit',
  });
  const pwdHint = h('div', { className: 'settings-action-desc' });
  const pwdForm = h(
    'form',
    {
      className: 'account-import-drawer settings-account-pwd-form',
      autocomplete: 'off',
      hidden: true,
      onSubmit: submitPasswordDrawer,
    },
    [
      pwdModeSegment.el,
      h('div', { className: 'account-import-row' }, [
        pwdCurrentInput,
        pwdNewInput,
        pwdConfirmInput,
        pwdSubmitBtn,
      ]),
      pwdHint,
    ]
  );

  // Credential Import Drawer
  const credential = h('input', {
    type: 'password',
    className: 'settings-text-input account-import-input',
    required: true,
    autocomplete: 'off',
    spellcheck: 'false',
    maxlength: 16384,
  });
  const save = h('button', {
    type: 'submit',
    className: 'btn-primary',
  });
  const importHint = h('div', { className: 'settings-action-desc' });
  const form = h(
    'form',
    {
      className: 'settings-account-form account-import-drawer',
      autocomplete: 'off',
      hidden: true,
      onSubmit: importCredential,
    },
    [
      h('div', { className: 'account-import-row' }, [credential, save]),
      importHint,
    ]
  );

    function clearPasswordInputs() {
    unlockInput.value = '';
    pwdCurrentInput.value = '';
    pwdNewInput.value = '';
    pwdConfirmInput.value = '';
  }

  function setPasswordMode(mode) {
    pwdModeSegment.setProps({ modelValue: mode, options: getPwdModeOptions() });
  }

  function update({ riskAccepted, vaultLocked, canOperateVault, canWrite }) {
    const { importOpen, pwdDrawerOpen, pwdManageMode, forgotResetOpen, confirmTarget } = getView();
    // Unlock Notice
    patchAttr(unlockBox, 'hidden', !riskAccepted || state.supported !== true || !vaultLocked);
    patchText(unlockHintLabel, t(key('vaultLockedHint')));
    patchText(forgotToggleBtn, t(key('forgotPwdToggle')));
    patchAttr(unlockInput, 'placeholder', t(key('unlockPlaceholder')));
    patchAttr(unlockInput, 'disabled', !canOperateVault);
    patchText(unlockSubmitBtn, t(key('unlockBtn')));
    patchAttr(unlockSubmitBtn, 'disabled', !canOperateVault);
    const showResetSection = forgotResetOpen && vaultLocked;
    patchAttr(resetHintEl, 'hidden', !showResetSection);
    patchAttr(resetActionsWrap, 'hidden', !showResetSection);
    patchAttr(resetVaultBtn, 'hidden', !showResetSection);
    patchText(resetHintEl, t(key('resetVaultHint')));
    const armedVaultReset =
      confirmTarget?.type === 'resetVault' && confirmTarget.key === 'vault';
    patchText(resetVaultBtn, t(key(armedVaultReset ? 'resetVaultConfirm' : 'resetVaultBtn')));
    patchAttr(resetVaultBtn, 'disabled', !canOperateVault);

    // Passphrase Drawer (`SegmentedControl` for Change / Disable)
    const showPwdDrawer = riskAccepted && pwdDrawerOpen && !vaultLocked && state.supported === true;
    patchAttr(pwdForm, 'hidden', !showPwdDrawer);
    if (showPwdDrawer) {
      const isSetNew = !state.vaultSecurity.enabled;
      const isDisableMode = !isSetNew && pwdManageMode === 'disable';
      const disableBlockedNoKeyring = !state.keyringAvailable && isDisableMode;
      patchAttr(pwdModeSegment.el, 'hidden', isSetNew);
      if (!isSetNew) {
        pwdModeSegment.setProps({ modelValue: pwdManageMode, options: getPwdModeOptions() });
      }

      patchAttr(pwdCurrentInput, 'hidden', isSetNew);
      patchAttr(pwdCurrentInput, 'placeholder', t(key('pwdCurrentPlaceholder')));
      patchAttr(pwdCurrentInput, 'disabled', !canOperateVault || disableBlockedNoKeyring);

      patchAttr(pwdNewInput, 'hidden', isDisableMode);
      patchAttr(pwdNewInput, 'placeholder', t(key('pwdNewPlaceholder')));
      patchAttr(pwdNewInput, 'disabled', !canOperateVault);

      patchAttr(pwdConfirmInput, 'hidden', isDisableMode);
      patchAttr(pwdConfirmInput, 'placeholder', t(key('pwdConfirmPlaceholder')));
      patchAttr(pwdConfirmInput, 'disabled', !canOperateVault);

      patchText(
        pwdSubmitBtn,
        t(key(isSetNew ? 'pwdEnableSubmit' : isDisableMode ? 'pwdDisableSubmit' : 'pwdChangeSubmit'))
      );
      patchClasses(pwdSubmitBtn, {
        'btn-primary': !isDisableMode,
        'btn-secondary': isDisableMode,
        'btn-danger-confirm': isDisableMode,
      });
      patchAttr(pwdSubmitBtn, 'disabled', !canOperateVault || disableBlockedNoKeyring);
      const pwdHintKey =
        disableBlockedNoKeyring
          ? 'keyringUnavailable'
          : isSetNew && state.passphraseRequired
            ? 'passphraseRequired'
            : isSetNew
              ? 'pwdSetHint'
              : 'pwdManageHint';
      patchText(pwdHint, t(key(pwdHintKey)));
    }

    patchAttr(form, 'hidden', !riskAccepted || !importOpen || vaultLocked || state.supported === false);
    patchAttr(credential, 'placeholder', t(key('credentialPlaceholder')));
    patchAttr(credential, 'disabled', !canWrite);
    patchText(save, t(key('save')));
    patchAttr(save, 'disabled', !canWrite);
    patchText(importHint, t(key('importHint')));
  }

  function destroy() {
    pwdModeSegment.destroy();
    credential.value = '';
    clearPasswordInputs();
  }

  return { unlockBox, pwdForm, form, update, setPasswordMode, clearPasswordInputs, destroy,
    refs: { credential, unlockInput, pwdCurrentInput, pwdNewInput, pwdConfirmInput } };
}
