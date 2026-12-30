import { bootstrapCodockApp } from "./generated.js";

function start(): void {
  const root = document.getElementById("app");
  if (!root) {
    throw new Error("Missing #app container");
  }
  bootstrapCodockApp(root);
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start);
  } else {
    start();
  }
}
