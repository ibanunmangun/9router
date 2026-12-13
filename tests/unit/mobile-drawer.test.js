/** @vitest-environment jsdom */
import React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import PropTypes from "prop-types";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const source = readFileSync(path.resolve(testDir, "../../src/shared/components/Header.js"), "utf8");
const compiled = execFileSync(process.execPath, ["-e", 'const {transformSync}=require("esbuild");process.stdout.write(transformSync(require("fs").readFileSync(0,"utf8"),{loader:"jsx",format:"cjs",jsx:"automatic"}).code)'], { cwd: path.resolve(testDir, ".."), input: source, encoding: "utf8", timeout: 30000 });
const Hidden = () => null;
const dependencies = {
  react: React, "react/jsx-runtime": jsxRuntime, "prop-types": PropTypes,
  "next/navigation": { usePathname: () => "/dashboard/endpoint" },
  "next/link": ({ children }) => React.createElement("a", null, children),
  "@/shared/components/ProviderIcon": Hidden,
  "@/shared/components/HeaderMenu": Hidden,
  "@/shared/components/HeaderLanguage": Hidden,
  "@/shared/components/ThemeToggle": Hidden,
  "@/shared/components/DonateModal": Hidden,
  "@/store/headerSearchStore": { useHeaderSearchStore: selector => selector({ visible: false }) },
  "@/store/headerFilterStore": { useHeaderFilterStore: selector => selector({ visible: false }) },
  "@/shared/constants/config": { OAUTH_PROVIDERS: {}, APIKEY_PROVIDERS: {} },
  "@/shared/constants/providers": { MEDIA_PROVIDER_KINDS: [], AI_PROVIDERS: {} },
  "@/shared/utils/providerIcon": { getProviderIconSrc: () => null },
  "@/i18n/runtime": { translate: text => text },
};
const loadedModule = { exports: {} };
new Function("require", "module", "exports", compiled)((id) => {
  if (!(id in dependencies)) throw new Error(`Unexpected header dependency: ${id}`);
  return dependencies[id];
}, loadedModule, loadedModule.exports);
const Header = loadedModule.exports.default;

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

test("navigation trigger is named, controls the drawer, and reflects its open state", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ authenticated: true })));
  const onMenuClick = vi.fn();
  const { rerender } = render(React.createElement(Header, { onMenuClick, sidebarOpen: false }));
  const trigger = screen.getByRole("button", { name: /navigation|menu/i });
  expect(trigger.getAttribute("aria-controls")).toBe("mobile-sidebar");
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(trigger);
  expect(onMenuClick).toHaveBeenCalledOnce();
  rerender(React.createElement(Header, { onMenuClick, sidebarOpen: true }));
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
});
