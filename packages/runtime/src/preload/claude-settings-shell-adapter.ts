export interface SettingsShellEnvironment {
  document: Document;
  MutationObserver: typeof MutationObserver;
  ResizeObserver: typeof ResizeObserver;
  getComputedStyle(element: Element): Pick<CSSStyleDeclaration, "display" | "visibility">;
  getBoundingClientRect(element: Element): Pick<DOMRect, "width" | "height">;
  windowEvents: Pick<Window, "addEventListener" | "removeEventListener">;
}

export interface SettingsNavigationItem {
  id: string;
  title: string;
  iconSvg?: string;
  badge?: string;
}

export interface SettingsNavigationGroup {
  id: string;
  title: string;
  items: SettingsNavigationItem[];
  headerAction?: SettingsNavigationHeaderAction;
}

export interface SettingsNavigationHeaderAction {
  id: string;
  label: string;
  title: string;
  onClick(): void | Promise<void>;
}

export interface SettingsShellAdapter {
  start(): void;
  stop(): void;
  setNavigation(
    groups: SettingsNavigationGroup[],
    activate: (id: string) => void,
    nativeRestored?: () => void,
  ): void;
  setNavigationMountListener(listener: (visible: boolean) => void): void;
  setVisibilityListener(listener: (visible: boolean) => void): void;
  setActive(id: string | null): void;
  showPanel(id: string, render: (root: HTMLElement) => void | (() => void)): void;
  restoreNative(): void;
}

interface SettingsShell {
  dialog: HTMLElement;
  nav: HTMLElement;
  navHost: HTMLElement;
  nativeButton: HTMLButtonElement;
  content: HTMLElement;
}

const activeNavigationClasses = ["bg-fill-ghost-selected", "font-medium", "text-primary"];
const legacyActiveNavigationClasses = ["bg-alpha-2", "font-medium", "text-primary"];
const inactiveNavigationClasses = [
  "text-primary",
  "hover:bg-fill-ghost-hover",
  "hover:text-primary",
];
const navigationStateClasses = [...new Set([
  ...activeNavigationClasses,
  ...legacyActiveNavigationClasses,
  ...inactiveNavigationClasses,
  "text-secondary",
])];
const dialogSelector = '[role="dialog"][data-cds]';
const settingsOverlay = "settings_modal";
const nativeSettingsRowIds = ["general-settings", "claude-code-settings", "account-settings"];
const settingsVisibilityAttributes = ["class", "style", "hidden", "aria-hidden", "open", "data-closed"];
const portalObservation = { childList: true, attributes: true, attributeFilter: settingsVisibilityAttributes };
const dialogIdentityObservation = { attributes: true, attributeFilter: ["role", "data-cds", "data-perf-overlay"] };
const portalChildIdentityObservation = {
  attributes: true,
  attributeFilter: [...dialogIdentityObservation.attributeFilter, "data-base-ui-portal", "data-cds-portal"],
};

type DialogScope = "candidate" | "hidden" | "settings";

function dialogObservation(scope: DialogScope): MutationObserverInit {
  if (scope === "candidate") return { ...dialogIdentityObservation, childList: true };
  const visible = scope === "settings";
  return { ...portalObservation, childList: visible, subtree: visible };
}

export function createClaudeSettingsShellAdapter(
  environment: SettingsShellEnvironment,
): SettingsShellAdapter {
  let started = false;
  let observer: MutationObserver | null = null;
  let legacyObserver: MutationObserver | null = null;
  let resizeObserver: ResizeObserver | null = null;
  const portals = new Set<HTMLElement>();
  const pendingPortalChildren = new Set<HTMLElement>();
  const dialogs = new Map<HTMLElement, DialogScope>();
  let shell: SettingsShell | null = null;
  let shellVisible = false;
  let groups: SettingsNavigationGroup[] = [];
  let groupElements: HTMLElement[] = [];
  let navigationKey: string | null = null;
  let activateNavigation: (id: string) => void = () => {};
  let notifyNativeRestored: () => void = () => {};
  let activeId: string | null = null;
  let activeRender: ((root: HTMLElement) => void | (() => void)) | null = null;
  let activeTeardown: (() => void) | null = null;
  let panel: HTMLElement | null = null;
  let nativeSelection: { button: HTMLButtonElement; classes: string[]; ariaCurrent: string | null } | null = null;
  let notifyNavigationMount: (visible: boolean) => void = () => {};
  let notifyVisibility: ((visible: boolean) => void) | null = null;
  let lastVisible = false;
  const hiddenNativeChildren = new Map<HTMLElement, string>();

  function start(): void {
    if (started) return;
    started = true;
    observer = new environment.MutationObserver(onSettingsMutations);
    observer.observe(environment.document.body, { childList: true });
    if (discoverDialogs(environment.document.body.children)) syncDialogs();
  }

  function stop(): void {
    if (!started && !shell) return;
    restoreNative();
    removeNavigationGroups();
    observer?.disconnect();
    observer = null;
    legacyObserver?.disconnect();
    legacyObserver = null;
    resizeObserver?.disconnect();
    resizeObserver = null;
    portals.clear();
    pendingPortalChildren.clear();
    dialogs.clear();
    setShellVisible(false);
    shell = null;
    groups = [];
    navigationKey = null;
    lastVisible = false;
    started = false;
  }

  function setNavigation(
    nextGroups: SettingsNavigationGroup[],
    activate: (id: string) => void,
    nativeRestored: () => void = () => {},
  ): void {
    groups = nextGroups;
    activateNavigation = activate;
    notifyNativeRestored = nativeRestored;
    if (!shellVisible) return;
    if (activeId && !groups.some((group) => group.items.some((item) => item.id === activeId))) {
      restoreNative();
    }
    syncNavigation();
  }

  function setNavigationMountListener(listener: (visible: boolean) => void): void {
    notifyNavigationMount = listener;
  }

  function setVisibilityListener(listener: (visible: boolean) => void): void {
    notifyVisibility = listener;
    lastVisible = shellVisible;
    listener(lastVisible);
  }

  function setActive(id: string | null): void {
    activeId = id;
    if (shellVisible) syncNavigationActiveState();
  }

  function showPanel(
    id: string,
    render: (root: HTMLElement) => void | (() => void),
  ): void {
    if (!shellVisible) return;
    runActiveTeardown();
    activeId = id;
    activeRender = render;
    renderActivePanel();
  }

  function restoreNative(restoreSelection = true): void {
    const wasActive = activeId !== null || activeRender !== null || panel !== null;
    runActiveTeardown();
    restoreShellDom();
    activeId = null;
    activeRender = null;
    syncNavigationActiveState();
    if (restoreSelection) restoreNativeSelection();
    else nativeSelection = null;
    if (wasActive) notifyNativeRestored();
  }

  function discoverDialogs(nodes: ArrayLike<Node>): boolean {
    let found = false;
    for (const node of Array.from(nodes)) {
      if (node.nodeType !== 1 || !node.isConnected) continue;
      const element = node as HTMLElement;
      if (portals.has(element) || dialogs.has(element)) continue;
      if (element.matches(dialogSelector)) {
        const overlay = element.getAttribute("data-perf-overlay");
        if (overlay !== null && overlay !== settingsOverlay) continue;
        const scope = overlay === settingsOverlay ? "hidden" : "candidate";
        pendingPortalChildren.delete(element);
        dialogs.set(element, scope);
        observer?.observe(element, dialogObservation(scope));
        if (scope === "hidden") observeDialogSize(element);
        found = true;
      } else if (
        element.hasAttribute("data-base-ui-portal") ||
        element.hasAttribute("data-cds-portal") ||
        // Claude Desktop mounts its Base UI portals inside this dedicated body child.
        (element.parentElement === environment.document.body && element.getAttribute("id") === "portal-root")
      ) {
        pendingPortalChildren.delete(element);
        portals.add(element);
        observer?.observe(element, portalObservation);
        // Claude mounts the Base UI host, CDS wrapper, and dialog in separate commits.
        if (discoverDialogs(element.children)) found = true;
      } else if (!pendingPortalChildren.has(element) && isPortalChild(element)) {
        // A portal wrapper or popup can acquire its identity after insertion.
        pendingPortalChildren.add(element);
        observer?.observe(element, portalChildIdentityObservation);
      }
    }
    return found;
  }

  function onSettingsMutations(records: MutationRecord[]): void {
    let needsSync = false;
    let removedHost = false;
    for (const { target: node, type, addedNodes, removedNodes } of records) {
      const target = node as HTMLElement;
      if (target === environment.document.body || portals.has(target)) {
        if (type === "childList") {
          if (discoverDialogs(addedNodes)) needsSync = true;
          removedHost ||= Array.from(removedNodes).some((node) => {
            const element = node as HTMLElement;
            return portals.has(element) || dialogs.has(element) || pendingPortalChildren.has(element);
          });
        } else if ([...dialogs].some(([dialog, scope]) => scope !== "candidate" && target.contains(dialog))) {
          needsSync = true;
        }
      } else if (pendingPortalChildren.has(target)) {
        if (isPortalChild(target) && discoverDialogs([target])) needsSync = true;
      } else {
        needsSync = true;
      }
    }
    if (removedHost) {
      // MutationObserver has no way to detach a single target.
      observer?.disconnect();
      observer?.observe(environment.document.body, { childList: true });
      for (const portal of portals) {
        if (isInPortalScope(portal)) observer?.observe(portal, portalObservation);
        else portals.delete(portal);
      }
      for (const element of pendingPortalChildren) {
        if (isPortalChild(element)) observer?.observe(element, portalChildIdentityObservation);
        else pendingPortalChildren.delete(element);
      }
      for (const [dialog, scope] of dialogs) {
        if (isInPortalScope(dialog)) observer?.observe(dialog, dialogObservation(scope));
        else {
          resizeObserver?.unobserve(dialog);
          dialogs.delete(dialog);
          needsSync = true;
        }
      }
      if (![...dialogs.values()].some((scope) => scope !== "candidate")) {
        resizeObserver?.disconnect();
        resizeObserver = null;
      }
    }
    if (needsSync) syncDialogs();
  }

  function isPortalChild(element: HTMLElement): boolean {
    const parent = element.parentElement;
    return element.tagName === "DIV" && parent !== null && portals.has(parent) && isInPortalScope(parent);
  }

  function isInPortalScope(element: HTMLElement): boolean {
    let parent = element.parentElement;
    while (parent && portals.has(parent)) parent = parent.parentElement;
    return parent === environment.document.body;
  }

  function syncDialogVisibility(): void {
    for (const [dialog, scope] of dialogs) {
      if (scope === "candidate") continue;
      if (isDialogVisible(dialog) !== (scope !== "hidden")) {
        syncDialogs();
        return;
      }
    }
  }

  function syncDialogs(): void {
    if (!started) return;
    legacyObserver?.disconnect();
    let found: SettingsShell | null = null;
    for (const [dialog, existingScope] of dialogs) {
      let candidate: SettingsShell | null = null;
      if (existingScope === "candidate") {
        const overlay = dialog.getAttribute("data-perf-overlay");
        if (!dialog.matches(dialogSelector) || (overlay !== null && overlay !== settingsOverlay)) continue;
        if (overlay !== settingsOverlay) {
          candidate = findSettingsShell(dialog);
          if (!candidate) {
            observeLegacyNavigation(dialog);
            continue;
          }
        }
        observeDialogSize(dialog);
      }
      const visible = isDialogVisible(dialog);
      const scope = visible ? "settings" : "hidden";
      if (scope !== existingScope) {
        dialogs.set(dialog, scope);
        observer?.observe(dialog, dialogObservation(scope));
      }
      if (visible) found ??= candidate ?? findSettingsShell(dialog);
    }
    syncShell(found);
  }

  function observeDialogSize(dialog: HTMLElement): void {
    resizeObserver ??= new environment.ResizeObserver(syncDialogVisibility);
    resizeObserver.observe(dialog);
  }

  function observeLegacyNavigation(dialog: HTMLElement): void {
    const observeChildren = (target: Element, subtree = false): void => {
      legacyObserver ??= new environment.MutationObserver(syncDialogs);
      legacyObserver.observe(target, { childList: true, subtree });
    };
    const hosts = [dialog, ...Array.from(dialog.children).filter(isContentsWrapper)];
    for (const host of hosts) {
      if (host !== dialog) observeChildren(host);
      const nav = Array.from(host.children).find((child) => child.tagName === "NAV");
      if (!nav) continue;
      observeChildren(nav);
      for (const rowId of nativeSettingsRowIds) {
        const row = nav.querySelector(`[data-testid="${rowId}"]`);
        if (row) observeChildren(row, true);
      }
      for (const section of Array.from(nav.children)) {
        if (section.tagName !== "DIV") continue;
        observeChildren(section);
        for (const list of Array.from(section.children)) {
          if (list.tagName === "UL") observeChildren(list);
        }
      }
    }
  }

  function syncShell(found: SettingsShell | null): void {
    if (!found) {
      const wasVisible = shellVisible;
      setShellVisible(false);
      if (wasVisible) restoreNative();
      if (shell && dialogs.get(shell.dialog) !== "hidden") {
        shell = null;
        removeNavigationGroups();
      }
      publishVisibility();
      return;
    }
    setShellVisible(true);
    if (
      shell?.dialog === found.dialog &&
      shell.nav === found.nav &&
      shell.navHost === found.navHost &&
      shell.nativeButton === found.nativeButton &&
      shell.content === found.content &&
      groupElements.every((element) => found.dialog.contains(element))
    ) {
      syncNavigation();
      syncNavigationActiveState();
      publishVisibility();
      return;
    }

    const retainedId = activeId;
    const retainedRender = activeRender;
    runActiveTeardown();
    restoreShellDom();
    removeNavigationGroups();
    if (!shell || shell.dialog !== found.dialog || shell.nav !== found.nav || shell.nativeButton !== found.nativeButton) {
      nativeSelection = null;
    }
    shell = found;
    navigationKey = null;
    activeId = retainedId;
    activeRender = retainedRender;
    syncNavigation();
    if (activeId && activeRender) renderActivePanel();
    publishVisibility();
  }

  function syncNavigation(): void {
    if (!shell) return;
    const currentShell = shell;
    const desiredKey = groups.map((group) => [
      group.id,
      group.title,
      group.headerAction
        ? `${group.headerAction.id}|${group.headerAction.label}|${group.headerAction.title}`
        : "",
      ...group.items.map((item) => `${item.id}|${item.title}|${item.iconSvg ?? ""}|${item.badge ?? ""}`),
    ].join("\n")).join("\n---\n");
    const renderedGroupCount = groups.filter((group) => group.items.length > 0).length;
    const hadAttachedNavigation = groupElements.length > 0 &&
      groupElements.every((element) =>
        currentShell.dialog.contains(element) && currentShell.navHost.contains(element));
    const attached = groupElements.length === renderedGroupCount &&
      groupElements.every((element) =>
        currentShell.dialog.contains(element) && currentShell.navHost.contains(element));
    if (navigationKey === desiredKey && attached) return;

    removeNavigationGroups();
    for (const group of groups) {
      if (group.items.length === 0) continue;
      const container = environment.document.createElement("div");
      container.setAttribute("data-claudepp-settings-group", group.id);
      container.className = "flex flex-col gap-sm";
      const heading = environment.document.createElement("div");
      heading.className = "flex items-center justify-between gap-sm px-sm pt-md text-caption text-muted";
      const label = environment.document.createElement("span");
      label.setAttribute("data-claudepp-settings-group-label", group.id);
      label.textContent = group.title;
      label.className = "min-w-0 flex-1 truncate";
      heading.appendChild(label);
      if (group.headerAction) heading.appendChild(createHeaderAction(group.id, group.headerAction));
      const list = environment.document.createElement("ul");
      list.className = "flex flex-col gap-px";
      for (const item of group.items) list.appendChild(createNavigationItem(item));
      container.append(heading, list);
      shell.navHost.appendChild(container);
      groupElements.push(container);
    }
    navigationKey = desiredKey;
    syncNavigationActiveState();
    if (groupElements.length > 0 && !hadAttachedNavigation) {
      notifyNavigationMount(shellVisible);
    }
  }

  function createHeaderAction(
    groupId: string,
    action: SettingsNavigationHeaderAction,
  ): HTMLButtonElement {
    const button = environment.document.createElement("button");
    button.type = "button";
    button.setAttribute("data-claudepp-settings-group-action", action.id);
    button.setAttribute("aria-label", action.title);
    button.title = action.title;
    button.textContent = action.label;
    Object.assign(button.style, {
      display: "inline-flex",
      height: "20px",
      borderRadius: "9999px",
      border: "0",
      background: "#0A84FF",
      color: "#FFFFFF",
      padding: "0 8px",
      fontSize: "10px",
      fontWeight: "700",
      lineHeight: "20px",
      letterSpacing: "0",
      textTransform: "none",
      boxShadow: "0 1px 2px rgba(0, 0, 0, 0.18)",
    });
    button.addEventListener("mouseenter", () => {
      button.style.background = "#0071E3";
    });
    button.addEventListener("mouseleave", () => {
      button.style.background = "#0A84FF";
    });
    const actionId = action.id;
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      const current = groups.find((candidate) => candidate.id === groupId)?.headerAction;
      if (current?.id === actionId) void current.onClick();
    });
    return button;
  }

  function createNavigationItem(item: SettingsNavigationItem): HTMLLIElement {
    const row = environment.document.createElement("li");
    const button = environment.document.createElement("button");
    button.type = "button";
    button.className = shell?.nativeButton.className ?? "";
    button.setAttribute("data-claudepp-settings-page", item.id);
    button.setAttribute("aria-label", item.title);
    if (item.iconSvg) {
      const icon = environment.document.createElement("span");
      icon.setAttribute("data-claudepp-settings-icon", "true");
      icon.setAttribute("aria-hidden", "true");
      icon.className = "shrink-0";
      Object.assign(icon.style, {
        display: "inline-flex",
        width: "20px",
        height: "20px",
        flex: "0 0 20px",
        alignItems: "center",
        justifyContent: "center",
      });
      icon.innerHTML = item.iconSvg;
      button.appendChild(icon);
    }
    const label = environment.document.createElement("span");
    label.className = "min-w-0 flex-1 truncate";
    label.textContent = item.title;
    button.appendChild(label);
    if (item.badge) {
      const badge = environment.document.createElement("span");
      badge.setAttribute("data-claudepp-settings-badge", item.id);
      badge.textContent = item.badge;
      badge.style.cssText = [
        "margin-left:auto",
        "min-width:20px",
        "height:18px",
        "padding:0 6px",
        "border-radius:999px",
        "background:#d97757",
        "color:white",
        "font-size:11px",
        "line-height:18px",
        "text-align:center",
      ].join(";");
      button.appendChild(badge);
    }
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      activateNavigation(item.id);
    });
    row.appendChild(button);
    return row;
  }

  function syncNavigationActiveState(): void {
    if (!shell) return;
    for (const group of groupElements) {
      for (const button of Array.from(
        group.querySelectorAll<HTMLButtonElement>("[data-claudepp-settings-page]"),
      )) {
        setNavigationButtonActive(button, button.getAttribute("data-claudepp-settings-page") === activeId);
      }
    }
    if (!activeId) return;
    for (const button of Array.from(shell.nav.querySelectorAll<HTMLButtonElement>("button"))) {
      if (groupElements.some((group) => group.contains(button))) continue;
      if (isSelectedNativeButton(button)) {
        const classes = new Set(button.className.split(/\s+/).filter(Boolean));
        nativeSelection = {
          button,
          classes: navigationStateClasses.filter((className) => classes.has(className)),
          ariaCurrent: button.getAttribute("aria-current"),
        };
        setNavigationButtonActive(button, false);
      }
    }
  }

  function restoreNativeSelection(): void {
    const selection = nativeSelection;
    nativeSelection = null;
    if (!selection || !shell?.nav.contains(selection.button) || !selection.button.isConnected) return;
    const nativeButtons = Array.from(shell.nav.querySelectorAll<HTMLButtonElement>("button"))
      .filter((button) => !groupElements.some((group) => group.contains(button)));
    if (nativeButtons.some(isSelectedNativeButton)) return;
    const classes = new Set(selection.button.className.split(/\s+/).filter(Boolean));
    for (const className of navigationStateClasses) classes.delete(className);
    for (const className of selection.classes) classes.add(className);
    const nextClassName = [...classes].join(" ");
    if (selection.button.className !== nextClassName) selection.button.className = nextClassName;
    if (selection.ariaCurrent === null) selection.button.removeAttribute("aria-current");
    else selection.button.setAttribute("aria-current", selection.ariaCurrent);
  }

  function renderActivePanel(): void {
    if (!shell || !activeId || !activeRender) return;
    restoreShellDom();
    hideNativeContent();
    panel = environment.document.createElement("section");
    panel.setAttribute("data-claudepp-settings-panel", activeId);
    panel.style.cssText = "width:100%;height:100%;overflow:auto;padding:24px;box-sizing:border-box;";
    const root = environment.document.createElement("div");
    root.setAttribute("data-claudepp-settings-page-root", activeId);
    panel.appendChild(root);
    shell.content.appendChild(panel);
    try {
      const teardown = activeRender(root);
      activeTeardown = typeof teardown === "function" ? teardown : null;
    } catch (error) {
      const message = environment.document.createElement("div");
      message.setAttribute("role", "alert");
      message.textContent = `Unable to render this settings page: ${errorMessage(error)}`;
      root.appendChild(message);
    }
    syncNavigationActiveState();
  }

  function hideNativeContent(): void {
    if (!shell) return;
    for (const child of Array.from(shell.content.children) as HTMLElement[]) {
      if (child === panel) continue;
      if (!hiddenNativeChildren.has(child)) hiddenNativeChildren.set(child, child.style.display);
      child.style.display = "none";
    }
  }

  function restoreShellDom(): void {
    panel?.remove();
    panel = null;
    for (const [child, display] of hiddenNativeChildren) child.style.display = display;
    hiddenNativeChildren.clear();
  }

  function runActiveTeardown(): void {
    const teardown = activeTeardown;
    activeTeardown = null;
    if (!teardown) return;
    try {
      teardown();
    } catch {}
  }

  function removeNavigationGroups(): void {
    for (const group of groupElements) group.remove();
    groupElements = [];
    navigationKey = null;
  }

  function setShellVisible(visible: boolean): void {
    if (shellVisible === visible) return;
    shellVisible = visible;
    if (visible) {
      environment.windowEvents.addEventListener("resize", syncDialogVisibility);
      environment.document.addEventListener("click", onDocumentClick, true);
    } else {
      environment.windowEvents.removeEventListener("resize", syncDialogVisibility);
      environment.document.removeEventListener("click", onDocumentClick, true);
    }
  }

  function isDialogVisible(dialog: HTMLElement): boolean {
    if (!dialog.isConnected || dialog.hasAttribute("data-closed")) return false;
    const style = environment.getComputedStyle(dialog);
    if (style.display === "none" || style.visibility === "hidden") return false;
    const rect = environment.getBoundingClientRect(dialog);
    return rect.width > 0 && rect.height > 0;
  }

  function publishVisibility(): void {
    if (shellVisible === lastVisible) return;
    lastVisible = shellVisible;
    notifyVisibility?.(shellVisible);
  }

  function onDocumentClick(event: Event): void {
    if (!shellVisible || !shell || !activeId) return;
    const target = event.target as { closest?: (selector: string) => Element | null } | null;
    const control = target?.closest?.("button,a,[role='link']");
    if (!control || !shell.nav.contains(control as Node)) return;
    if (groupElements.some((group) => group.contains(control as Node))) return;
    restoreNative(control === nativeSelection?.button);
  }

  return {
    start,
    stop,
    setNavigation,
    setNavigationMountListener,
    setVisibilityListener,
    setActive,
    showPanel,
    restoreNative,
  };
}

function findSettingsShell(dialog: HTMLElement): SettingsShell | null {
  const directChildren = Array.from(dialog.children) as HTMLElement[];
  // display: contents 保留 DOM 包装层，新版设置将导航和内容放在该层中。
  const wrapper = directChildren.find((child) =>
    isContentsWrapper(child) &&
    Array.from(child.children).some((nested) => nested.tagName === "NAV"));
  const layoutChildren = wrapper ? Array.from(wrapper.children) as HTMLElement[] : directChildren;
  const nav = layoutChildren.find((child) => child.tagName === "NAV");
  // 新布局的内容面板在可选顶部栏之后；旧布局保持原来的查找顺序。
  const contentCandidates = wrapper ? layoutChildren.slice().reverse() : layoutChildren;
  const content = contentCandidates.find((child) => child !== nav && child.tagName === "DIV");
  if (!nav || !content) return null;
  const nativeButton = findNativeSettingsButton(nav);
  if (!nativeButton) return null;
  const nativeList = nativeButton.closest("ul");
  const navHost = nativeList?.parentElement;
  if (!navHost || navHost.tagName !== "DIV") return null;
  return { dialog, nav, navHost, nativeButton, content };
}

function isContentsWrapper(element: Element): boolean {
  return element.tagName === "DIV" && element.className.split(/\s+/).includes("contents");
}

function findNativeSettingsButton(nav: HTMLElement): HTMLButtonElement | null {
  // Claude keeps the settings row IDs when it renames or translates their labels.
  const rowButton = (id: string) =>
    nav.querySelector(`[data-testid="${id}"]`)?.querySelector<HTMLButtonElement>("button");
  const [generalId, codeId, accountId] = nativeSettingsRowIds;
  if (rowButton(generalId)) {
    const anchor = rowButton(codeId) ?? rowButton(accountId);
    if (anchor) return anchor;
  }
  const buttons = Array.from(nav.querySelectorAll<HTMLButtonElement>("button"));
  if (!buttons.some((button) => compactLabel(button.textContent) === "General")) return null;
  return buttons.find((button) => compactLabel(button.textContent) === "Claude Code") ?? null;
}

function setNavigationButtonActive(button: HTMLButtonElement, active: boolean): void {
  const classes = new Set(button.className.split(/\s+/).filter(Boolean));
  const add = active ? activeNavigationClasses : inactiveNavigationClasses;
  for (const className of navigationStateClasses) classes.delete(className);
  for (const className of add) classes.add(className);
  const nextClassName = [...classes].join(" ");
  if (button.className !== nextClassName) button.className = nextClassName;
  if (active) {
    if (button.getAttribute("aria-current") !== "page") button.setAttribute("aria-current", "page");
  } else if (button.hasAttribute("aria-current")) {
    button.removeAttribute("aria-current");
  }
}

function hasAllClasses(button: HTMLButtonElement, required: string[]): boolean {
  const classes = new Set(button.className.split(/\s+/).filter(Boolean));
  return required.every((className) => classes.has(className));
}

function isSelectedNativeButton(button: HTMLButtonElement): boolean {
  return button.getAttribute("aria-current") === "page" ||
    hasAllClasses(button, activeNavigationClasses) ||
    hasAllClasses(button, legacyActiveNavigationClasses);
}

function compactLabel(value: string | null): string {
  return (value ?? "").replace(/[\uE000-\uF8FF]/g, "").replace(/\s+/g, " ").trim();
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
