import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import InfoPopover from './InfoPopover.svelte';

describe('InfoPopover', () => {
  let target: HTMLElement;
  let outside: HTMLElement;
  let instances: Record<string, unknown>[] = [];

  beforeEach(() => {
    target = document.createElement('div');
    outside = document.createElement('p');
    document.body.append(target, outside);
  });

  afterEach(() => {
    for (const instance of instances) unmount(instance);
    instances = [];
    target.remove();
    outside.remove();
  });

  function render(label = 'Limit', text = 'Requests allowed per window.') {
    const host = document.createElement('div');
    target.appendChild(host);
    instances.push(mount(InfoPopover, { target: host, props: { label, text } }));
    flushSync();
    return host;
  }

  const button = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('button.info-btn')!;
  const note = (host: HTMLElement) => host.querySelector('[role="note"]');

  function click(el: HTMLElement) {
    el.click();
    flushSync();
  }

  function fire(el: EventTarget, event: Event) {
    el.dispatchEvent(event);
    flushSync();
  }

  it('is closed at first, with a button named after the field', () => {
    const host = render();
    expect(note(host)).toBeNull();
    expect(button(host).getAttribute('aria-label')).toBe('About Limit');
    expect(button(host).getAttribute('aria-expanded')).toBe('false');
    expect(button(host).getAttribute('type')).toBe('button');
  });

  it('opens on click, shows the text, and links the button to the note', () => {
    const host = render();
    click(button(host));

    expect(note(host)?.textContent).toBe('Requests allowed per window.');
    expect(button(host).getAttribute('aria-expanded')).toBe('true');
    expect(button(host).getAttribute('aria-controls')).toBe(note(host)?.id);
  });

  it('closes when the button is clicked again', () => {
    const host = render();
    click(button(host));
    click(button(host));
    expect(note(host)).toBeNull();
  });

  it('closes on Escape and returns focus to the button', () => {
    const host = render();
    click(button(host));
    fire(document, new KeyboardEvent('keydown', { key: 'Escape' }));

    expect(note(host)).toBeNull();
    expect(document.activeElement).toBe(button(host));
  });

  it('ignores other keys', () => {
    const host = render();
    click(button(host));
    fire(document, new KeyboardEvent('keydown', { key: 'a' }));
    expect(note(host)).not.toBeNull();
  });

  it('closes on a press outside, and stays open on a press inside the note', () => {
    const host = render();
    click(button(host));

    fire(note(host)!, new Event('pointerdown', { bubbles: true }));
    expect(note(host)).not.toBeNull();

    fire(outside, new Event('pointerdown', { bubbles: true }));
    expect(note(host)).toBeNull();
  });

  it('opening one closes another, so only one note shows at a time', () => {
    const first = render('Limit', 'First');
    const second = render('Window', 'Second');
    click(button(first));

    // A real click starts with a pointerdown, which the open note treats as a press outside
    fire(button(second), new Event('pointerdown', { bubbles: true }));
    click(button(second));

    expect(note(first)).toBeNull();
    expect(note(second)?.textContent).toBe('Second');
  });

  it('gives each note its own id', () => {
    const first = render();
    const second = render();
    click(button(first));
    fire(button(second), new Event('pointerdown', { bubbles: true }));
    click(button(second));
    expect(button(first).getAttribute('aria-controls')).not.toBe(button(second).getAttribute('aria-controls'));
  });
});
