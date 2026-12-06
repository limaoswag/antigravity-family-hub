/**
 * @fileoverview Vue-inspired lightweight component kernel supporting
 * props, custom v-model value transmission (emit('update:modelValue', val)),
 * reactive subscriptions, and lifecycle cleanup.
 */

import { createDisposableScope } from './disposableScope.js';

export function defineComponent({ name, setup }) {
  return function createInstance(initialProps = {}) {
    const props = { ...initialProps };
    const scope = createDisposableScope(name);

    function emit(event, payload) {
      // Support Vue-style onUpdateModelValue / onChange prop callbacks
      if (event === 'update:modelValue') {
        if (typeof props.onUpdateModelValue === 'function') {
          props.onUpdateModelValue(payload);
        }
        if (typeof props.onChange === 'function') {
          props.onChange(payload);
        }
      }
    }

    function onCleanup(fn) {
      if (typeof fn === 'function') {
        scope.add(fn);
      }
    }

    let setupResult = null;

    function setProps(nextProps = {}) {
      Object.assign(props, nextProps);
      if (setupResult && typeof setupResult.onPropsChange === 'function') {
        setupResult.onPropsChange(props);
      }
    }

    function setValue(nextValue) {
      setProps({ modelValue: nextValue });
    }

    try {
      setupResult = setup({
        props,
        getProps: () => props,
        setProps,
        emit,
        onCleanup,
      });
    } catch (error) {
      scope.dispose();
      throw error;
    }

    function destroy() {
      scope.dispose();
      if (setupResult.el?.parentNode) {
        setupResult.el.parentNode.removeChild(setupResult.el);
      }
    }

    return {
      name,
      el: setupResult.el,
      refs: setupResult.refs || {},
      setProps,
      setValue,
      destroy,
      ...setupResult.methods,
    };
  };
}
