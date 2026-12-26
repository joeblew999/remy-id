// The rules in AGENTS.md ("Wording") that a machine can check:
// - A public page writes no English into its JSX. Every word a person signing in reads comes from
//   Paraglide (`m.*`, messages/*.json), so it is translated; only the brand "Remy ID", a single
//   letter (the logo mark) and symbols may be written in place.
// - No internal name (Worker, NodeWarden, D1, KV, JWKS, fnox, Void, oRPC) in any language's
//   messages, or in the words of a public page.
// Pages are read with Vite's own parser (the one the build uses), so comments and code never count:
// only JSX text, person-facing attributes and the strings an expression in JSX renders.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parseAst } from "vite-plus";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

const ROOT = join(import.meta.dirname, "..");

/** The screens anyone sees: sign-in, consent, account, home, the error pages, and the frame around them. */
const PUBLIC_PAGES = [
  "server/pages/sign-in.tsx",
  "server/pages/consent.tsx",
  "server/pages/account.tsx",
  "server/pages/index.tsx",
  "server/pages/layout.tsx",
  "server/pages/_not-found.tsx",
  "server/pages/_error.tsx",
  "server/components/ErrorScreen.tsx",
  // /account's "Change email address" and "Passkeys".
  "server/components/EmailChange.tsx",
  "server/components/Passkeys.tsx",
];

/** The error pages and what they render: Void's `error.message` is English, so they never show it. */
const ERROR_SCREENS = [
  "server/pages/_not-found.tsx",
  "server/pages/_error.tsx",
  "server/components/ErrorScreen.tsx",
  "server/lib/shared/error-page.ts",
];

/** Names of Remy ID's own machinery: never in words a person signing in reads. */
const INTERNAL_NAME = /\b(?:Worker|NodeWarden|D1|KV|JWKS|fnox|oRPC|Void)\b/;

/** A messages file: flat key → text (the "$schema" entry is text too). */
const MessagesSchema = z.record(z.string(), z.string());

/** What may be written in place: the brand. */
const ALLOWED_WORDS = ["Remy ID"];

/** Attributes whose value a person reads or hears (a screen reader reads labels and titles). */
const PERSON_FACING_ATTRIBUTE =
  /^(?:aria-label|aria-description|aria-roledescription|aria-valuetext|alt|title|placeholder|label|hint|question|effect|description)$|(?:Label|Text|Title|Hint)$/;

interface Words {
  text: string;
  line: number;
}

/** An ESTree node as Vite's parser gives it: a type, where it starts, and its other fields. */
const NodeSchema = z.looseObject({ type: z.string(), start: z.number() });
type AstNode = z.infer<typeof NodeSchema>;
const CookedSchema = z.object({ cooked: z.string().nullable() });

function isNode(value: unknown): value is AstNode {
  return NodeSchema.safeParse(value).success;
}

/** A field that holds one node, or null. */
function nodeAt(node: AstNode, key: string): AstNode | null {
  const value = node[key];
  return isNode(value) ? value : null;
}

/** A field that holds a list of nodes ([] for anything else). */
function nodesAt(node: AstNode, key: string): Array<AstNode> {
  const value = node[key];
  return Array.isArray(value) ? value.filter(isNode) : [];
}

/** A field that holds a string, or "". */
function textAt(node: AstNode, key: string): string {
  const value = node[key];
  return typeof value === "string" ? value : "";
}

function children(node: AstNode): Array<AstNode> {
  return Object.keys(node).flatMap((key) => {
    const one = nodeAt(node, key);
    return one ? [one] : nodesAt(node, key);
  });
}

/** The strings an expression puts on screen as they are: literals, and either side of a choice. */
function renderedStrings(expression: AstNode | null): Array<{ text: string; start: number }> {
  if (!expression) {
    return [];
  }
  switch (expression.type) {
    case "Literal":
      return typeof expression["value"] === "string"
        ? [{ text: expression["value"], start: expression.start }]
        : [];
    case "TemplateLiteral":
      return nodesAt(expression, "quasis").map((quasi) => {
        const value = CookedSchema.safeParse(quasi["value"]);
        return { text: value.success ? (value.data.cooked ?? "") : "", start: quasi.start };
      });
    case "ConditionalExpression":
      return [
        ...renderedStrings(nodeAt(expression, "consequent")),
        ...renderedStrings(nodeAt(expression, "alternate")),
      ];
    case "LogicalExpression":
      return textAt(expression, "operator") === "&&"
        ? renderedStrings(nodeAt(expression, "right"))
        : [
            ...renderedStrings(nodeAt(expression, "left")),
            ...renderedStrings(nodeAt(expression, "right")),
          ];
    case "ParenthesizedExpression":
      return renderedStrings(nodeAt(expression, "expression"));
    default:
      return [];
  }
}

function attributeName(node: AstNode): string {
  const name = nodeAt(node, "name");
  return name?.type === "JSXIdentifier" ? textAt(name, "name") : "";
}

/** Every piece of text a page's JSX shows a person, with its line. */
function visibleWords(source: string, file = "page.tsx"): Array<Words> {
  const ast: unknown = parseAst(source, { lang: "tsx" });
  const lineOf = (offset: number) => source.slice(0, offset).split("\n").length;
  const found: Array<Words> = [];
  const add = (text: string, offset: number) => {
    if (text.trim()) {
      found.push({ text: text.trim(), line: lineOf(offset) });
    }
  };
  const visit = (node: AstNode, parent: AstNode | null) => {
    if (node.type === "JSXText") {
      add(textAt(node, "value"), node.start);
    } else if (node.type === "JSXAttribute" && PERSON_FACING_ATTRIBUTE.test(attributeName(node))) {
      const value = nodeAt(node, "value");
      if (value?.type === "Literal") {
        add(textAt(value, "value"), value.start);
      } else if (value?.type === "JSXExpressionContainer") {
        for (const piece of renderedStrings(nodeAt(value, "expression"))) {
          add(piece.text, piece.start);
        }
      }
    } else if (
      node.type === "JSXExpressionContainer" &&
      (parent?.type === "JSXElement" || parent?.type === "JSXFragment")
    ) {
      for (const piece of renderedStrings(nodeAt(node, "expression"))) {
        add(piece.text, piece.start);
      }
    }
    for (const child of children(node)) {
      visit(child, node);
    }
  };
  if (!isNode(ast)) {
    throw new Error(`could not parse ${file}`);
  }
  visit(ast, null);
  return found;
}

/** Text that is more than the brand, single letters and symbols: English written into the page. */
function isWrittenEnglish(text: string): boolean {
  const rest = ALLOWED_WORDS.reduce((left, word) => left.replaceAll(word, " "), text);
  return /[A-Za-z]{2,}/.test(rest);
}

function read(path: string): string {
  return readFileSync(join(ROOT, path), "utf8");
}

describe("wording: public pages", () => {
  it("the check finds English in JSX text, labels and rendered strings, and passes the brand", () => {
    const sample = [
      "export default () => (",
      "  <div>",
      "    <p>Hello there</p>",
      '    <input placeholder="Email address" aria-label={ok ? "Search" : null} className="h-9" />',
      '    {busy ? "Saving" : m.save()}',
      "    <span>Remy ID · {m.footer_tagline()}</span>",
      "    <b>R</b>",
      '    {" · "}',
      "    {/* A comment with words */}",
      '    <Button size="lg" variant="outline">{m.sign_in()}</Button>',
      "  </div>",
      ");",
    ].join("\n");
    const english = visibleWords(sample)
      .filter((words) => isWrittenEnglish(words.text))
      .map((words) => words.text);
    expect(english).toEqual(["Hello there", "Email address", "Search", "Saving"]);
  });

  it("reads the real pages: the header's brand is found and allowed", () => {
    const layout = visibleWords(read("server/pages/layout.tsx")).map((words) => words.text);
    expect(layout).toContain("Remy ID");
    expect(layout.some(isWrittenEnglish)).toBe(false);
  });

  for (const page of PUBLIC_PAGES) {
    it(`${page} takes every word from Paraglide (m.*)`, () => {
      const written = visibleWords(read(page), page)
        .filter((words) => isWrittenEnglish(words.text))
        .map((words) => `${page}:${words.line} ${JSON.stringify(words.text)}`);
      expect(written).toEqual([]);
    });

    it(`${page} names no internal machinery`, () => {
      const internal = visibleWords(read(page), page)
        .filter((words) => INTERNAL_NAME.test(words.text))
        .map((words) => `${page}:${words.line} ${JSON.stringify(words.text)}`);
      expect(internal).toEqual([]);
    });
  }
});

describe("wording: error pages", () => {
  for (const file of ERROR_SCREENS) {
    it(`${file} shows no server message, only Paraglide's words by status`, () => {
      expect(read(file)).not.toMatch(/\.message\b/);
    });
  }
});

describe("wording: messages", () => {
  const files = readdirSync(join(ROOT, "messages")).filter((name) => name.endsWith(".json"));

  it("covers every language's messages", () => {
    expect(files.length).toBeGreaterThan(1);
    expect(files).toContain("en.json");
  });

  it("names no internal machinery in any language", () => {
    const internal: Array<string> = [];
    for (const file of files) {
      const messages = MessagesSchema.parse(JSON.parse(read(`messages/${file}`)));
      for (const [key, words] of Object.entries(messages)) {
        if (key !== "$schema" && INTERNAL_NAME.test(words)) {
          internal.push(`${file} ${key}: ${words}`);
        }
      }
    }
    expect(internal).toEqual([]);
  });

  it("the internal-name check matches the names as words, not inside other words", () => {
    expect(INTERNAL_NAME.test("Restart the Worker")).toBe(true);
    expect(INTERNAL_NAME.test("Saved in NodeWarden")).toBe(true);
    expect(INTERNAL_NAME.test("Void's inbox")).toBe(true);
    expect(INTERNAL_NAME.test("Avoid this")).toBe(false);
    expect(INTERNAL_NAME.test("Workers of the world")).toBe(false);
    expect(INTERNAL_NAME.test("Your devices")).toBe(false);
  });
});
