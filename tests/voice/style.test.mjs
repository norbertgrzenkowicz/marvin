import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const css = readFileSync(fileURLToPath(new URL('../../web/voice/style.css', import.meta.url)), 'utf8');

test('voice styles are scoped to the call dialog and use the graphite palette', () => {
  assert.match(css, /dialog\.vc\s*\{/);
  assert.match(css, /--vc-bg:\s*#151516;/);
  assert.match(css, /--vc-text:\s*#f5f5f7;/);
  assert.match(css, /--vc-accent:\s*#ff8766;/);
  assert.match(css, /dialog\.vc::backdrop/);
  assert.match(css, /dialog\.vc \[hidden\]\s*\{\s*display:\s*none !important;/);
});

test('voice styles respect reduced motion and keep every animation covered', () => {
  const reduceBlock = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'));
  assert.ok(reduceBlock.includes('animation: none !important'));
  assert.ok(reduceBlock.includes('transition: none !important'));
  assert.ok(reduceBlock.includes('dialog.vc::backdrop'));
  assert.match(reduceBlock, /dialog\.vc \*/);
});

test('voice styles define states for listening, speaking, thinking, muted, and touch targets', () => {
  for (const state of ['listening', 'speaking', 'thinking']) {
    assert.ok(css.includes(`dialog.vc[data-state="${state}"]`), state);
  }
  assert.ok(css.includes('dialog.vc[data-muted="true"]'));
  assert.match(css, /\.vc-mute\s*\{[^}]*inline-size:\s*48px;[^}]*block-size:\s*48px;/s);
  assert.match(css, /\.vc-hang\s*\{[^}]*block-size:\s*48px;/s);
  assert.match(css, /\.vc-input\s*\{[^}]*font-size:\s*16px;/s);
});
