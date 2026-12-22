// SPDX-License-Identifier: GPL-3.0-only

/**
 * Getting bytes IN from the operator and OUT to them.
 *
 * Three browser primitives that have nothing to do with helicopters and
 * everything to do with the fact heliup runs in a tab: a file chooser that
 * needs a live click, and two downloads. They previously lived in the app shell beside the
 * flows that call them, which made every one of those flows untestable without
 * a document even when the interesting part had no DOM in it.
 *
 * Nothing here reaches for the transport, the registry or module state — see
 * the `ui/` convention. They take what they are given and produce a browser
 * effect.
 */

/**
 * One-shot file chooser; resolves undefined when the operator cancels.
 *
 * Must be called INSIDE the operator's click: `input.click()` on a detached
 * element is a gesture-requiring API like any other, and an `await` between the
 * click and this call can spend the activation it needs.
 */
export function pickFile(accept: string): Promise<File | undefined> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.addEventListener('change', () => resolve(input.files?.[0]), { once: true });
    input.addEventListener('cancel', () => resolve(undefined), { once: true });
    input.click();
  });
}

/** Hand the operator a raw binary file download. */
export function downloadBytes(name: string, bytes: Uint8Array, mimeType: string): void {
  const blob = new Blob([new Uint8Array(bytes)], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 0);
}

/** Hand the operator a file. The only durable home for anything device-SOT. */
export function downloadJson(name: string, body: unknown): void {
  const blob = new Blob([JSON.stringify(body, null, 1)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  URL.revokeObjectURL(url);
}

/**
 * Hand over an object URL that is already held.
 *
 * Separate from {@link downloadJson} because the URL OUTLIVES the click: an ESC
 * firmware image is read once and stays downloadable for the life of the page,
 * so this must not revoke what it did not create.
 */
export function downloadUrl(url: string, name: string): void {
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  anchor.click();
}
