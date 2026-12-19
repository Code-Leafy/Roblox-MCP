// ESLint (flat config) — correctness gate for the TypeScript server.
//
// Scope is intentionally src/ only: the Luau loader is a separate language,
// the test suite uses erasable-syntax fixtures with loose typing by design,
// and formatting is governed by .editorconfig rather than a formatter
// (a repo-wide reformat is deliberately deferred). Errors block CI;
// `no-explicit-any` stays a warning because loader/JSON boundaries in this
// codebase intentionally use broad types.
import eslint from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: ["dist/**", "node_modules/**"],
  },
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["src/**/*.ts"],
    rules: {
      // Deliberate: sanitizers strip C0 control ranges ([\x00-\x1f] etc.).
      "no-control-regex": "off",
      // Burn-down warnings (visible in CI lint output, non-blocking):
      // dead initial assignments and let-that-could-be-const, including the
      // intentional late-assignment refs pattern in server.ts.
      "no-useless-assignment": "warn",
      "prefer-const": "warn",
      "@typescript-eslint/no-explicit-any": "warn",
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
      ],
    },
  },
);
