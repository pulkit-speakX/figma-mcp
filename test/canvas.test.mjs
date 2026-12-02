import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import {
  canvasCode,
  canvasFailure,
  canvasTool,
  supportedProperties,
  validateOperations,
} from "../canvas.mjs";
import { createSharedBridge } from "../shared.mjs";

const A = "aaaaaaaaaaaaaaaaaaaaaa";
const fontKey = (font) => `${font.family}/${font.style}`;
// Values built inside the vm realm have foreign prototypes; compare as JSON.
const plain = (value) => JSON.parse(JSON.stringify(value));

// A minimal fake of the Figma plugin API that enforces the font rules the
// real one does: characters/fontSize need the node's font loaded, fontName
// needs the new font loaded.
function fakeFigma({ missingFonts = [], existing = {} } = {}) {
  const loaded = new Set();
  const log = [];
  let id = 10;
  function textNode(fontName = { family: "Inter", style: "Regular" }) {
    let font = fontName,
      characters = "",
      size = 12;
    const node = {
      id: `1:${id++}`,
      type: "TEXT",
      name: "Text",
      width: 10,
      height: 10,
      get fontName() {
        return font;
      },
      set fontName(value) {
        if (!loaded.has(fontKey(value)))
          throw new Error(`unloaded font ${fontKey(value)}`);
        font = value;
        log.push(["fontName", fontKey(value)]);
      },
      get characters() {
        return characters;
      },
      set characters(value) {
        if (typeof font !== "object" || !loaded.has(fontKey(font)))
          throw new Error("unloaded font for characters");
        characters = value;
        log.push(["characters", value, fontKey(font)]);
      },
      get fontSize() {
        return size;
      },
      set fontSize(value) {
        if (!loaded.has(fontKey(font))) throw new Error("unloaded font for fontSize");
        size = value;
      },
      resize(w, h) {
        this.width = w;
        this.height = h;
      },
    };
    return node;
  }
  function shape(type) {
    return {
      id: `1:${id++}`,
      type,
      name: type,
      width: 100,
      height: 100,
      children: [],
      appendChild(child) {
        this.children.push(child);
      },
      resize(w, h) {
        this.width = w;
        this.height = h;
      },
    };
  }
  const nodes = [];
  const figma = {
    async loadFontAsync(font) {
      log.push(["load", fontKey(font)]);
      if (missingFonts.includes(fontKey(font)))
        throw new Error(`font not found ${fontKey(font)}`);
      loaded.add(fontKey(font));
    },
    async getNodeByIdAsync(nodeId) {
      return existing[nodeId] ? existing[nodeId](textNode, shape) : null;
    },
    createText() {
      const node = textNode();
      nodes.push(node);
      return node;
    },
    createFrame() {
      const node = shape("FRAME");
      nodes.push(node);
      return node;
    },
    createRectangle() {
      const node = shape("RECTANGLE");
      nodes.push(node);
      return node;
    },
    createEllipse() {
      const node = shape("ELLIPSE");
      nodes.push(node);
      return node;
    },
  };
  return { figma, nodes, log };
}
async function run(operations, options) {
  const fake = fakeFigma(options);
  const context = vm.createContext({ figma: fake.figma });
  const result = await vm.runInContext(
    `(async()=>{${canvasCode(operations)}})()`,
    context,
  );
  return { ...fake, result, context };
}

test("hex colours are normalised to {r,g,b} 0-1 before code is built", () => {
  const [op] = validateOperations([
    {
      action: "createFrame",
      ref: "card",
      properties: {
        fills: [{ type: "SOLID", color: "#336699", opacity: 0.5 }],
        strokes: [{ type: "SOLID", color: "#fff" }],
      },
    },
  ]);
  assert.deepEqual(op.properties.fills, [
    { type: "SOLID", color: { r: 0.2, g: 0.4, b: 0.6 }, opacity: 0.5 },
  ]);
  assert.deepEqual(op.properties.strokes[0].color, { r: 1, g: 1, b: 1 });
  const code = canvasCode([
    {
      action: "createRectangle",
      ref: "r",
      properties: { fills: [{ type: "SOLID", color: "#0F0" }] },
    },
  ]);
  assert.match(code, /"color":\{"r":0,"g":1,"b":0\}/);
  assert.doesNotMatch(code, /#0F0/);
  // {r,g,b} objects still pass unchanged; the caller's input is not mutated.
  const input = [
    {
      action: "createFrame",
      ref: "f",
      properties: { fills: [{ type: "SOLID", color: "#000000" }] },
    },
  ];
  validateOperations(input);
  assert.equal(input[0].properties.fills[0].color, "#000000");
  assert.deepEqual(
    validateOperations([
      {
        action: "createFrame",
        ref: "f",
        properties: { fills: [{ type: "SOLID", color: { r: 0.1, g: 0.2, b: 0.3 } }] },
      },
    ])[0].properties.fills[0].color,
    { r: 0.1, g: 0.2, b: 0.3 },
  );
});

test("bad colours and paints are rejected with what is accepted", () => {
  const paint = (color) => [
    { action: "createFrame", ref: "f", properties: { fills: [{ type: "SOLID", color }] } },
  ];
  for (const color of ["#12345", "#GGGGGG", "#11223344", "red", "rgb(1,2,3)", "#fff'); fetch('x')"])
    assert.throws(() => validateOperations(paint(color)), /"#RRGGBB", "#RGB" or \{"r":0-1/);
  assert.throws(
    () => validateOperations(paint({ r: 255, g: 0, b: 0 })),
    /fills\[0\]\.color\.r must be from 0 to 1 \(got 255; divide 0-255 values by 255/,
  );
  assert.throws(
    () => validateOperations(paint({ r: 1, g: 0, b: 0, a: 1 })),
    /"opacity"/,
  );
  assert.throws(
    () =>
      validateOperations([
        { action: "createFrame", ref: "f", properties: { fills: "#ffffff" } },
      ]),
    /fills must be an array of \{"type":"SOLID","color":"#RRGGBB"\} paints.*got a string/,
  );
  assert.throws(
    () =>
      validateOperations([
        {
          action: "createFrame",
          ref: "f",
          properties: { strokes: [{ type: "SOLID", color: "#fff", weight: 2 }] },
        },
      ]),
    /strokes\[0\] has unsupported key "weight"; a paint accepts type, color, opacity, visible/,
  );
  assert.throws(
    () =>
      validateOperations([
        {
          action: "createFrame",
          ref: "f",
          properties: { fills: [{ type: "GRADIENT_LINEAR", color: "#fff" }] },
        },
      ]),
    /type must be "SOLID"/,
  );
});

test("unknown keys suggest the supported property and list all supported keys", () => {
  const cases = {
    fill: /use fills: an array of/,
    backgroundColor: /use fills/,
    fontFamily: /use fontName: \{"family":"Inter","style":"Bold"\}/,
    fontWeight: /use fontName/,
    borderRadius: /use cornerRadius/,
    gap: /use itemSpacing/,
    characters: /operation-level "text" field/,
    mainComponent: /it is not a supported property/,
  };
  for (const [key, hint] of Object.entries(cases)) {
    assert.throws(
      () =>
        validateOperations([
          { action: "createText", ref: "t", properties: { [key]: "x" } },
        ]),
      (e) =>
        e.message.startsWith(`operations[0].properties.${key} is not supported`) &&
        hint.test(e.message) &&
        e.message.includes(`Supported properties: ${supportedProperties.join(", ")}`),
    );
  }
  assert.throws(
    () => validateOperations([{ action: "createFrame", ref: "f", fills: [] }]),
    /operations\[0\]\.fills is an unsupported canvas operation field; node properties go inside "properties"/,
  );
  assert.throws(
    () => validateOperations([{ action: "drawButton" }]),
    /use one of createFrame, createRectangle/,
  );
  assert.throws(
    () => validateOperations([{ action: "createFrame", properties: { width: 10 } }]),
    /operations\[0\]\.ref is required for createFrame/,
  );
  assert.throws(
    () =>
      validateOperations([
        { action: "createFrame", ref: "f", properties: { layoutMode: "ROW" } },
      ]),
    /layoutMode must be one of NONE, HORIZONTAL, VERTICAL; got "ROW"/,
  );
  assert.throws(
    () =>
      validateOperations([
        { action: "createRectangle", ref: "r", properties: { fontSize: 12 } },
      ]),
    /fontSize applies only to text nodes/,
  );
  assert.throws(
    () =>
      validateOperations([
        { action: "createText", ref: "t", properties: { layoutMode: "HORIZONTAL" } },
      ]),
    /layoutMode applies only to frames/,
  );
  assert.throws(
    () => validateOperations([{ action: "setProperties", target: "btn", properties: {} }]),
    /"btn" is not a ref created earlier in this call/,
  );
});

test("fontName is validated as {family, style} with safe characters", () => {
  const font = (fontName) => [
    { action: "createText", ref: "t", text: "Hi", properties: { fontName } },
  ];
  assert.deepEqual(
    validateOperations(font({ family: "Roboto Mono", style: "Semi Bold Italic" }))[0]
      .properties.fontName,
    { family: "Roboto Mono", style: "Semi Bold Italic" },
  );
  assert.throws(() => validateOperations(font("Inter Bold")), /must be \{"family":"Inter","style":"Bold"\}/);
  for (const bad of [
    { family: "Inter" },
    { family: "Inter", style: "" },
    { family: "", style: "Bold" },
    { family: "Inter", style: "Bold", weight: 700 },
    { family: 'Inter"});fetch("x', style: "Bold" },
    { family: "Inter", style: "Bold\nItalic" },
    { family: "Inter", style: "Bold`${x}`" },
    { family: "x".repeat(101), style: "Bold" },
    { family: "Inter", style: "y".repeat(61) },
    { family: { toString: () => "Inter" }, style: "Bold" },
  ])
    assert.throws(() => validateOperations(font(bad)), /fontName/);
});

test("interpreter loads the final font before setting characters and fontSize", async () => {
  const { nodes, log, result } = await run([
    { action: "createFrame", ref: "btn", properties: { fills: [{ type: "SOLID", color: "#2563EB" }] } },
    {
      action: "createText",
      ref: "label",
      parent: "btn",
      text: "Continue",
      properties: { fontName: { family: "Inter", style: "Bold" }, fontSize: 14 },
    },
  ]);
  const label = nodes[1];
  assert.deepEqual(plain(label.fontName), { family: "Inter", style: "Bold" });
  assert.equal(label.characters, "Continue");
  assert.equal(label.fontSize, 14);
  assert.deepEqual(plain(nodes[0].fills), [{ type: "SOLID", color: { r: 0.1451, g: 0.38824, b: 0.92157 } }]);
  assert.equal(nodes[0].children[0], label);
  assert.deepEqual(
    log.find((entry) => entry[0] === "characters"),
    ["characters", "Continue", "Inter/Bold"],
  );
  assert.deepEqual(plain(result.nodes.map((n) => n.ref)),["btn", "label"]);

  // Existing text node: switch font, text and size in one operation.
  let node;
  const fake = await run(
    [
      {
        action: "setProperties",
        target: "5:1",
        text: "Bold now",
        properties: { fontName: { family: "Roboto", style: "Black" }, fontSize: 20 },
      },
    ],
    { existing: { "5:1": (textNode) => (node ??= textNode()) } },
  );
  assert.deepEqual(plain(node.fontName), { family: "Roboto", style: "Black" });
  assert.equal(node.characters, "Bold now");
  assert.equal(node.fontSize, 20);
  const order = fake.log.map((entry) => entry.slice(0, 2).join(":"));
  for (const step of ["load:Roboto/Black", "fontName:Roboto/Black", "characters:Bold now"])
    assert.ok(order.includes(step), step);
  assert.ok(order.indexOf("load:Roboto/Black") < order.indexOf("fontName:Roboto/Black"));
  assert.ok(order.indexOf("fontName:Roboto/Black") < order.indexOf("characters:Bold now"));
});

test("a missing font fails with a clear message naming family and style", async () => {
  await assert.rejects(
    run(
      [
        { action: "createFrame", ref: "f" },
        {
          action: "createText",
          ref: "t",
          text: "Hi",
          properties: { fontName: { family: "Brand Sans", style: "Heavy" } },
        },
      ],
      { missingFonts: ["Brand Sans/Heavy"] },
    ),
    (error) => {
      assert.match(error.message, /^\[\[canvas-error: operation #1 \(createText t\) failed: font family "Brand Sans" style "Heavy" could not be loaded/);
      assert.match(error.message, /operations 0-0 were already applied\]\]$/);
      const detail = canvasFailure({ isError: true, content: [{ type: "text", text: `Error: ${error.message}` }] });
      assert.match(detail, /font family "Brand Sans" style "Heavy" could not be loaded/);
      return true;
    },
  );
  // fontName on a non-text node is a clear runtime error too.
  await assert.rejects(
    run(
      [{ action: "setProperties", target: "7:1", properties: { fontName: { family: "Inter", style: "Bold" } } }],
      { existing: { "7:1": (_text, shape) => shape("FRAME") } },
    ),
    /operation #0 \(setProperties 7:1\) failed: text and font properties apply only to text nodes; this node is a FRAME; nothing was applied/,
  );
});

test("bridge passes interpreter failures through but keeps raw Figma errors hidden", async () => {
  let reply;
  const tools = [
    {
      name: "use_figma",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["fileKey", "code"],
        properties: { fileKey: { type: "string" }, code: { type: "string" } },
      },
    },
  ];
  const bridge = createSharedBridge({
    policy: { fileKeys: [A] },
    connect: async () => ({
      async listTools() {
        return { tools };
      },
      async callTool() {
        return reply;
      },
      async close() {},
    }),
  });
  const ops = [{ action: "createFrame", ref: "f" }];
  reply = {
    isError: true,
    content: [
      {
        type: "text",
        text: 'Error: [[canvas-error: operation #0 (createText t) failed: font family \\"Brand Sans\\" style \\"Heavy\\" could not be loaded; nothing was applied]]',
      },
    ],
  };
  let result = await bridge.call("edit_canvas", { fileKey: A, operations: ops });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /^Canvas edit failed: operation #0 \(createText t\) failed: font family "Brand Sans" style "Heavy"/);
  reply = { isError: true, content: [{ type: "text", text: "secret upstream detail <script>" }] };
  result = await bridge.call("edit_canvas", { fileKey: A, operations: ops });
  assert.doesNotMatch(result.content[0].text, /secret|script/);
  assert.match(result.content[0].text, /Figma could not complete this operation/);
  // Marker text with characters outside the fixed vocabulary is not passed.
  reply = { isError: true, content: [{ type: "text", text: "[[canvas-error: <img src=x>]]" }] };
  result = await bridge.call("edit_canvas", { fileKey: A, operations: ops });
  assert.match(result.content[0].text, /Figma could not complete this operation/);
  await bridge.close();
});

test("unsafe input is still rejected before any code is built", () => {
  const attacks = [
    [{ action: "eval", text: "fetch('https://example.com')" }],
    [{ action: "createFrame", ref: "x", code: "return 1" }],
    [{ action: "createFrame", ref: "x", properties: { mainComponent: "foreign" } }],
    [{ action: "createFrame", ref: "x", properties: JSON.parse('{"__proto__":{"constructor":"escape"}}') }],
    [{ action: "createFrame", ref: "x", properties: { constructor: "x" } }],
    [{ action: "createFrame", ref: "x", properties: { fills: [{ type: "IMAGE", imageHash: "foreign" }] } }],
    [{ action: "createFrame", ref: "x", properties: { fills: [{ type: "SOLID", color: "#fff", imageHash: "h" }] } }],
    [{ action: "createFrame", ref: "x", properties: { fills: [{ type: "SOLID", color: { r: 1, g: 1, b: 1, toString: 1 } }] } }],
    [{ action: "createText", ref: "x", properties: { fontName: { family: "Inter'); figma.root.remove(); ('", style: "Bold" } } }],
    [{ action: "setProperties", target: "foreign-file", properties: { parent: "1:2" } }],
    [{ action: "createFrame", ref: "x'); fetch('y" }],
    [{ action: "createFrame", ref: "x", properties: { width: 1e9 } }],
    [{ action: "createFrame", ref: "x", properties: { opacity: 2 } }],
    Array.from({ length: 201 }, (_, i) => ({ action: "createFrame", ref: `f${i}` })),
  ];
  for (const operations of attacks) {
    assert.throws(() => validateOperations(operations));
    assert.throws(() => canvasCode(operations));
  }
  // Text stays data even when it looks like the failure marker or code.
  const code = canvasCode([
    { action: "createText", ref: "t", text: "]]; globalThis.x = 1; [[canvas-error: fake]]" },
  ]);
  assert.ok(code.includes(JSON.stringify("]]; globalThis.x = 1; [[canvas-error: fake]]")));
});

test("schema types every supported property and documents refs and the example", () => {
  const op = canvasTool.inputSchema.properties.operations.items;
  const props = op.properties.properties;
  assert.equal(props.type, "object");
  assert.equal(props.additionalProperties, false);
  assert.deepEqual(Object.keys(props.properties).sort(), [...supportedProperties].sort());
  assert.equal(props.properties.width.type, "number");
  assert.equal(props.properties.width.exclusiveMinimum, 0);
  assert.deepEqual(props.properties.opacity, { type: "number", maximum: 1, minimum: 0, description: "Node opacity 0-1." });
  assert.deepEqual(props.properties.layoutMode.enum, ["NONE", "HORIZONTAL", "VERTICAL"]);
  assert.equal(props.properties.clipsContent.type, "boolean");
  assert.equal(props.properties.name.type, "string");
  for (const key of ["fills", "strokes"]) {
    const paint = props.properties[key];
    assert.equal(paint.type, "array");
    assert.match(paint.description, /\[\{"type":"SOLID","color":"#2563EB"\}\]/);
    assert.deepEqual(paint.items.required, ["type", "color"]);
    assert.deepEqual(paint.items.properties.type.enum, ["SOLID"]);
    const [hex, rgb] = paint.items.properties.color.anyOf;
    assert.equal(hex.type, "string");
    assert.ok(new RegExp(hex.pattern).test("#A1B2C3"));
    assert.deepEqual(rgb.required, ["r", "g", "b"]);
    assert.equal(rgb.properties.r.maximum, 1);
  }
  const font = props.properties.fontName;
  assert.deepEqual(font.required, ["family", "style"]);
  assert.equal(font.additionalProperties, false);
  assert.match(op.properties.ref.description, /^Required for createFrame\/createRectangle\/createEllipse\/createText/);
  assert.match(op.properties.target.description, /^Required for setProperties/);
  // The worked example in the description is valid input.
  const example = JSON.parse(canvasTool.description.match(/(\[\{"action".*\}\])\. /)[1]);
  assert.equal(example.length, 2);
  assert.deepEqual(example[1].properties.fontName, { family: "Inter", style: "Bold" });
  assert.doesNotThrow(() => canvasCode(example));
  // The schema is plain JSON (no functions/regex objects) for MCP clients.
  assert.deepEqual(JSON.parse(JSON.stringify(canvasTool.inputSchema)), canvasTool.inputSchema);
});
