/** @vitest-environment jsdom */
import React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import PropTypes from "prop-types";
import * as policy from "@/shared/utils/policyModelList.js";
import * as keyConstants from "@/shared/constants/apiKeys.js";
import { KEY_ACCESS_UNRESTRICTED } from "@/shared/constants/keyAccess.js";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const source = readFileSync(path.resolve(testDir, "../../src/app/(dashboard)/dashboard/endpoint/EndpointPageClient.js"), "utf8");
const compiled = execFileSync(process.execPath, ["-e", 'const {transformSync}=require("esbuild");process.stdout.write(transformSync(require("fs").readFileSync(0,"utf8"),{loader:"jsx",format:"cjs",jsx:"automatic"}).code)'], { cwd: path.resolve(testDir, ".."), input: source, encoding: "utf8", timeout: 30000 });
const Box = ({ children }) => React.createElement("div", null, children);
const Button = ({ children, onClick, disabled, ...props }) => React.createElement("button", { onClick, disabled, "aria-label": props["aria-label"] }, children);
const dependencies = {
  react: React, "react/jsx-runtime": jsxRuntime, "prop-types": PropTypes,
  "@/shared/components": {
    Card: Box, Button, Input: () => null, Modal: ({ isOpen, children }) => isOpen ? React.createElement(Box, null, children) : null,
    CardSkeleton: () => null, ModelSelectModal: () => null, Badge: Box, SegmentedControl: () => null,
    Toggle: ({ checked, disabled, title, onChange }) => React.createElement("button", {
      role: "switch", "aria-label": title, "aria-checked": checked, disabled, onClick: () => onChange(!checked),
    }),
    ConfirmModal: ({ isOpen, onConfirm }) => isOpen ? React.createElement(Button, { onClick: onConfirm }, "Confirm") : null,
  },
  "@/shared/hooks/useCopyToClipboard": { useCopyToClipboard: () => ({ copy: vi.fn(), copied: null }) },
  "./endpointConstants": { TUNNEL_BENEFITS: [] },
  "./endpointPing": {},
  "@/store/settingsStore": { getState: () => ({ fetchSettings: async () => ({ requireLogin: true, hasPassword: true }) }) },
  "./components/EndpointRow": () => null,
  "./components/StatusAlert": () => null,
  "./components/Tooltip": () => null,
  "./components/SecurityWarning": () => null,
  "@/shared/utils/policyModelList.js": policy,
  "./components/KeyLimitFields": { __esModule: true, default: () => null, limitFormFromKey: () => ({}), limitFormError: () => null, limitPayloadFromForm: () => ({}) },
  "./components/KeyLimitStatus": { KeyLimitBadge: () => null, KeyLimitMeter: () => null },
  "@/shared/constants/apiKeys.js": keyConstants,
  "@/shared/constants/keyAccess.js": { KEY_ACCESS_UNRESTRICTED },
  "./components/KeyAccessControls": { __esModule: true, default: () => null, KeyAccessSummary: () => null },
  "./components/keyAccessDraft": {},
  "./components/KeyEditor.module.css": {},
};
const loadedModule = { exports: {} };
new Function("require", "module", "exports", compiled)((id) => {
  if (!(id in dependencies)) throw new Error(`Unexpected endpoint dependency: ${id}`);
  return dependencies[id];
}, loadedModule, loadedModule.exports);
const EndpointPageClient = loadedModule.exports.default;

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

test("API key metadata and visibility controls remain available with long values", async () => {
  const key = { id: "fixture", name: "A long key name for narrow layouts", key: "qa-only-".repeat(20), note: "Fixture note", isActive: true, createdAt: "2026-12-01T00:00:00Z", access: { restricted: true } };
  vi.stubGlobal("fetch", vi.fn(async (url) => {
    if (url === "/api/keys") return Response.json({ keys: [key] });
    if (url === "/api/providers") return Response.json({ connections: [] });
    if (url === "/api/tunnel/status") return Response.json({});
    throw new Error(`Unexpected request: ${url}`);
  }));
  render(React.createElement(EndpointPageClient, { machineId: "fixture" }));
  expect(await screen.findByText(key.name)).toBeTruthy();
  expect(screen.getByText(key.note)).toBeTruthy();
  expect(screen.getByRole("button", { name: `Edit API key ${key.name}` })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Configure" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Usage" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Show key" }));
  expect(screen.getByText(key.key)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Hide key" }));
  expect(screen.queryByText(key.key)).toBeNull();
});

test("bulk key switch enables mixed keys and confirms before disabling them", async () => {
  let keys = [true, false].map((isActive, id) => ({
    id: String(id), name: `Key ${id}`, key: `fixture-key-${id}`, isActive, createdAt: "2026-12-01T00:00:00Z",
  }));
  const patch = vi.fn();
  vi.stubGlobal("fetch", vi.fn(async (url, options) => {
    if (url === "/api/keys" && options?.method === "PATCH") {
      const { isActive } = JSON.parse(options.body);
      patch(isActive);
      keys = keys.map(key => ({ ...key, isActive }));
      return Response.json({ isActive });
    }
    if (url === "/api/keys") return Response.json({ keys });
    if (url === "/api/providers") return Response.json({ connections: [] });
    if (url === "/api/tunnel/status") return Response.json({});
    throw new Error(`Unexpected request: ${url}`);
  }));
  render(React.createElement(EndpointPageClient, { machineId: "fixture" }));
  await screen.findByText("Key 0");

  const toggle = screen.getByRole("switch", { name: "All API keys" });
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  expect(screen.getByText("1 of 2 keys enabled")).toBeTruthy();
  fireEvent.click(toggle);
  await screen.findByText("2 of 2 keys enabled");
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  fireEvent.click(toggle);
  expect(patch.mock.calls).toEqual([[true]]);
  fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
  await screen.findByText("0 of 2 keys enabled");
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  expect(patch.mock.calls).toEqual([[true], [false]]);
});
