// Generated & synced with Codock html-ts Language SDK blocks
export function formatGreeting(name: string): string {
  return `Hello, ${name}!`;
}

export function renderHeroCard(root: HTMLElement, title: string, subtitle: string): void {
  let heading = root.querySelector<HTMLHeadingElement>("#codock-title");
  if (!heading) {
    heading = root.ownerDocument.createElement("h1");
    heading.id = "codock-title";
    root.appendChild(heading);
  }
  heading.textContent = title;

  let sub = root.querySelector<HTMLParagraphElement>("#codock-subtitle");
  if (!sub) {
    sub = root.ownerDocument.createElement("p");
    sub.id = "codock-subtitle";
    root.appendChild(sub);
  }
  sub.textContent = subtitle;
}

export function setStatusBadge(root: HTMLElement, badgeText: string): void {
  let badge = root.querySelector<HTMLSpanElement>("#codock-badge");
  if (!badge) {
    badge = root.ownerDocument.createElement("span");
    badge.id = "codock-badge";
    root.appendChild(badge);
  }
  badge.textContent = badgeText;
}

export function bootstrapCodockApp(root: HTMLElement): void {
  renderHeroCard(root, "Hello, Codock!", "Built with Codock HTML + TypeScript SDK");
  setStatusBadge(root, "html-ts v1.0.0");
  console.log("Hello, Codock!");
}
