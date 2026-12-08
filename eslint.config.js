import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import globals from "globals";

// Correctness rules only: formatting is Prettier's job.
export default defineConfig([
  { ignores: ["node_modules/"] },
  js.configs.recommended,
  {
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: "module",
      globals: { ...globals.node },
    },
    linterOptions: {
      reportUnusedDisableDirectives: "error",
    },
    rules: {
      // Rest siblings: `const { a, ...rest } = x` is how a key is left out of a copy.
      "no-unused-vars": ["error", { caughtErrors: "all", ignoreRestSiblings: true }],
      eqeqeq: ["error", "always"],
    },
  },
]);
