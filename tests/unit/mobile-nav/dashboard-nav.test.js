/** @vitest-environment jsdom */
import React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const source = readFileSync(path.resolve(testDir, "../../../src/shared/components/layouts/DashboardLayout.js"), "utf8");
const compiled = execFileSync(process.execPath, ["-e", 'const {transformSync}=require("esbuild");process.stdout.write(transformSync(require("fs").readFileSync(0,"utf8"),{loader:"jsx",format:"cjs",jsx:"automatic"}).code)'], { cwd: path.resolve(testDir, "../.."), input: source, encoding: "utf8", timeout: 30000 });
const dependencies = {
  react: React, "react/jsx-runtime": jsxRuntime,
  "next/navigation": { usePathname: () => "/dashboard/endpoint" },
  "@/store/notificationStore": { useNotificationStore: selector => selector({ notifications: [], removeNotification: () => {} }) },
  "../Header": ({ onMenuClick, sidebarOpen }) => React.createElement("button", { onClick: onMenuClick, "aria-controls": "mobile-sidebar", "aria-expanded": sidebarOpen }, "Navigation"),
  "../Sidebar": () => React.createElement("a", { href: "/dashboard" }, "Dashboard"),
};
const loadedModule = { exports: {} };
new Function("require", "module", "exports", compiled)((id) => {
  if (!(id in dependencies)) throw new Error(`Unexpected layout dependency: ${id}`);
  return dependencies[id];
}, loadedModule, loadedModule.exports);
const DashboardLayout = loadedModule.exports.default;

afterEach(cleanup);

test("drawer excludes hidden links and opens and closes with navigation and Escape", () => {
  render(React.createElement(DashboardLayout, null, "Page content"));
  const trigger = screen.getByRole("button", { name: "Navigation" });
  const drawer = document.getElementById(trigger.getAttribute("aria-controls"));
  const closedClasses = drawer.className;
  expect(drawer.hasAttribute("inert")).toBe(true);
  fireEvent.click(trigger);
  expect(drawer.hasAttribute("inert")).toBe(false);
  expect(drawer.className).not.toBe(closedClasses);
  expect(document.documentElement.classList.contains("lg-sidebar-open")).toBe(true);
  fireEvent.keyDown(document, { key: "Escape" });
  expect(drawer.hasAttribute("inert")).toBe(true);
  expect(drawer.className).toBe(closedClasses);
  expect(document.documentElement.classList.contains("lg-sidebar-open")).toBe(false);
});
