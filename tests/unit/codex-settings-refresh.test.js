/** @vitest-environment jsdom */
import React, { useState } from "react";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import * as jsxRuntime from "react/jsx-runtime";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as presets from "../../src/app/(dashboard)/dashboard/cli-tools/components/cliEndpointPresets.js";
import { afterEach, describe, expect, it } from "vitest";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const readSource = (relativePath) => readFile(path.resolve(testDir, relativePath), "utf8");

function loadSelector() {
  const source = readFileSync(path.resolve(testDir, "../../src/app/(dashboard)/dashboard/cli-tools/components/BaseUrlSelect.js"), "utf8");
  const compiled = execFileSync(process.execPath, ["-e", 'const fs = require("node:fs"); const { transformSync } = require("esbuild"); process.stdout.write(transformSync(fs.readFileSync(0, "utf8"), { loader: "jsx", format: "cjs", jsx: "automatic" }).code);'], {
    cwd: path.resolve(testDir, ".."), input: source, encoding: "utf8", timeout: 30000,
  });
  const dependencies = {
    react: React,
    "react/jsx-runtime": jsxRuntime,
    "@/shared/components": {
      Modal: ({ children, isOpen }) => isOpen ? React.createElement("div", null, children) : null,
      Button: ({ children, ...props }) => React.createElement("button", props, children),
    },
    "@/shared/constants/config": { UPDATER_CONFIG: { appPort: 20128 } },
    "./cliEndpointPresets": presets,
  };
  const loadedModule = { exports: {} };
  new Function("require", "module", "exports", compiled)((id) => {
    if (!(id in dependencies)) throw new Error(`Unexpected selector import: ${id}`);
    return dependencies[id];
  }, loadedModule, loadedModule.exports);
  return loadedModule.exports.default;
}

describe("Codex settings refresh", () => {
  it("bypasses cached status after applying a selected endpoint", async () => {
    const [routeSource, cardSource] = await Promise.all([
      readSource("../../src/app/api/cli-tools/codex-settings/route.js"),
      readSource("../../src/app/(dashboard)/dashboard/cli-tools/components/CodexToolCard.js"),
    ]);

    // Route Handlers already run on the server; a Server Action directive would reject this export.
    expect(routeSource).not.toContain('"use server";');
    expect(routeSource).toContain('export const dynamic = "force-dynamic";');
    expect(cardSource).toContain('fetch("/api/cli-tools/codex-settings", { cache: "no-store" })');
    expect(cardSource).toContain("setSelectedApiKey(apiKey);");
    expect(cardSource).toContain("setCustomBaseUrl(baseUrl);");
  });

  afterEach(() => {
    cleanup();
    window.localStorage.clear();
  });

  it("retains an unmatched active URL until the user selects another endpoint", () => {
    const BaseUrlSelect = loadSelector();
    function Selector() {
      const [value, setValue] = useState("");
      return React.createElement(BaseUrlSelect, {
        value,
        onChange: setValue,
        currentUrl: "https://custom.example/v1",
      });
    }

    render(React.createElement(Selector));
    expect(screen.getByRole("button", { name: "Endpoint: https://custom.example/v1" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Endpoint: https://custom.example/v1" }));
    fireEvent.click(screen.getByRole("button", { name: /127\.0\.0\.1/ }));
    expect(screen.getByRole("button", { name: /Endpoint: http:\/\/127\.0\.0\.1/ })).toBeTruthy();
  });
});
