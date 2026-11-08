import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import KeyValueEditor from './KeyValueEditor.svelte';

describe('KeyValueEditor trimOnBlur', () => {
  let target: HTMLElement;
  let instance: Record<string, unknown> | undefined;

  beforeEach(() => {
    target = document.createElement('div');
    document.body.appendChild(target);
  });

  afterEach(() => {
    if (instance) unmount(instance);
    instance = undefined;
    target.remove();
  });

  function mountEditor(key: string, value: string, trimOnBlur?: boolean) {
    const onchange = vi.fn();
    instance = mount(KeyValueEditor, {
      target,
      props: { items: [{ id: '1', key, value, enabled: true }], trimOnBlur, onchange },
    });
    flushSync();
    return onchange;
  }

  function blur(selector: string) {
    target.querySelector(selector)!.dispatchEvent(new Event('blur'));
    flushSync();
  }

  it('trims the key on blur', () => {
    const onchange = mountEditor('Accept ', 'json', true);
    blur('.col-key input');
    expect(onchange).toHaveBeenCalledTimes(1);
    expect(onchange.mock.calls[0][0][0].key).toBe('Accept');
  });

  it('trims the value on blur', () => {
    const onchange = mountEditor('Accept', ' json ', true);
    blur('.col-value input');
    expect(onchange).toHaveBeenCalledTimes(1);
    expect(onchange.mock.calls[0][0][0].value).toBe('json');
  });

  it('does not report a change when nothing needs trimming', () => {
    const onchange = mountEditor('Accept', 'json', true);
    blur('.col-key input');
    blur('.col-value input');
    expect(onchange).not.toHaveBeenCalled();
  });

  it('leaves whitespace alone without trimOnBlur', () => {
    const onchange = mountEditor('Accept ', ' json ');
    blur('.col-key input');
    blur('.col-value input');
    expect(onchange).not.toHaveBeenCalled();
  });
});
