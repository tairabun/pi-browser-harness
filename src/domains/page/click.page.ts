// Page-side code for browser_click; see fill.page.ts for the rules every `*.page.ts` module follows.

// What sits under the click point, relative to the element the click was aimed at.
export type HitInfo = {
  // The point lands on the target, inside it, or on an ancestor that wraps it (a label around an icon).
  readonly onTarget: boolean;
  // A short description of the element actually under the point, e.g. `div.modal-overlay "Close"`.
  readonly hit: string;
};

// `target` is the element the click aims at (Runtime.callFunctionOn's `this`), `hit` the element hit-testing found.
export function hitInfo(target: Element | null, hit: Element | null): HitInfo {
  if (hit?.nodeType !== 1) return { onTarget: false, hit: "nothing" };
  const onTarget = target !== null && (target === hit || target.contains(hit) || hit.contains(target));
  const tag = hit.tagName.toLowerCase();
  const id = hit.id ? "#" + hit.id : "";
  const cls = typeof hit.className === "string" && hit.className.trim() !== ""
    ? "." + hit.className.trim().split(/\s+/).slice(0, 2).join(".")
    : "";
  const label = (hit.getAttribute("aria-label") ?? hit.textContent).replace(/\s+/g, " ").trim().slice(0, 40);
  return { onTarget, hit: tag + id + cls + (label !== "" ? ' "' + label + '"' : "") };
}

// A link the guard kept Chrome from opening, for the harness to open in a background tab instead.
export type NewTabLink = { readonly url: string; readonly referrer: string };

// The guard's state, held by the harness as a remote object between arming and reading.
export type NewTabLinkGuard = { readonly controller: AbortController; link: NewTabLink | null };

// Armed just before a click in background mode, read back with takeNewTabLink just after.
//
// A link that asks for a new tab (target=_blank) makes Chrome open that tab selected and raise the browser window,
// whichever tab the click came from: the user's own tab is replaced on screen and the browser becomes the frontmost
// application. Nothing in CDP opens it in the background instead, so the guard cancels the link's default action and
// records where it led. It listens on window in the bubble phase, after every handler the page registered, and leaves
// alone a click the page already handled, a modified click, a link that keeps its opener and anything that is not a
// plain http(s) link. Only the first click is looked at.
export function armNewTabLinkGuard(): NewTabLinkGuard {
  const state: NewTabLinkGuard = { controller: new AbortController(), link: null };
  window.addEventListener("click", (e) => {
    state.controller.abort();
    if (!e.isTrusted || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const anchor = e.composedPath().find((n) => (n instanceof HTMLAnchorElement || n instanceof HTMLAreaElement) && n.hasAttribute("href"));
    if (!(anchor instanceof HTMLAnchorElement || anchor instanceof HTMLAreaElement)) return;
    const target = anchor.target !== "" ? anchor.target : document.querySelector("base[target]")?.getAttribute("target") ?? "";
    if (target.toLowerCase() !== "_blank") return;
    if (anchor.hasAttribute("download") || anchor.relList.contains("opener")) return;
    if (anchor.protocol !== "http:" && anchor.protocol !== "https:") return;
    // What Chrome's default policy (strict-origin-when-cross-origin) would have sent, unless the link opts out.
    const silent = anchor.relList.contains("noreferrer") || anchor.referrerPolicy === "no-referrer" || (location.protocol === "https:" && anchor.protocol === "http:");
    const referrer = silent || !/^https?:$/.test(location.protocol)
      ? ""
      : anchor.origin === location.origin ? location.href.split("#")[0] ?? "" : location.origin + "/";
    e.preventDefault();
    state.link = { url: anchor.href, referrer };
  }, { signal: state.controller.signal });
  return state;
}

// Disarms the guard (a click event may never have reached it) and hands back the link it stopped, if any.
export function takeNewTabLink(guard: NewTabLinkGuard): NewTabLink | null {
  guard.controller.abort();
  return guard.link;
}
