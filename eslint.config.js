import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import regexp from "eslint-plugin-regexp";
import globals from "globals";

// Correctness rules only: formatting is Prettier's job.
export default defineConfig([
  { ignores: ["node_modules/"] },
  js.configs.recommended,
  // Regular expressions: mistakes, needless parts and super-linear backtracking.
  regexp.configs["flat/recommended"],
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
      // Possible problems outside the recommended set.
      "array-callback-return": "error",
      "no-constructor-return": "error",
      "no-promise-executor-return": "error",
      "no-self-compare": "error",
      "no-template-curly-in-string": "error",
      "no-unmodified-loop-condition": "error",
      "no-unreachable-loop": "error",
      "prefer-const": "error",
      "no-var": "error",
    },
  },
]);
