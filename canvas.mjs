// A small data-only canvas language. Tenant callers never send JavaScript to
// Figma: this fixed interpreter is the only code the shared proxy executes.
// Validation runs before any code is built and returns a normalised copy, so
// the interpreter only ever sees supported keys and {r,g,b} 0-1 colours.
const nodeId = /^\d+[:-]\d+$/;
const reference = /^[A-Za-z][A-Za-z0-9_-]{0,40}$/;
const hexColor = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const fontFamily = /^[A-Za-z0-9][A-Za-z0-9 _.&+-]{0,99}$/;
const fontStyle = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,59}$/;
const LIMIT = 100000;

const actions = [
  "createFrame",
  "createRectangle",
  "createEllipse",
  "createText",
  "setProperties",
  "setText",
  "appendChild",
  "removeNode",
];
const fields = ["action", "ref", "target", "parent", "properties", "text"];
// Numeric properties and their bounds. `positive` means strictly > 0.
const numbers = {
  x: { min: -LIMIT },
  y: { min: -LIMIT },
  width: { positive: true },
  height: { positive: true },
  rotation: { min: -LIMIT },
  opacity: { min: 0, max: 1 },
  strokeWeight: { min: 0 },
  cornerRadius: { min: 0 },
  fontSize: { positive: true },
  itemSpacing: { min: -LIMIT },
  paddingTop: { min: 0 },
  paddingBottom: { min: 0 },
  paddingLeft: { min: 0 },
  paddingRight: { min: 0 },
};
const enums = {
  layoutMode: ["NONE", "HORIZONTAL", "VERTICAL"],
  primaryAxisSizingMode: ["FIXED", "AUTO"],
  counterAxisSizingMode: ["FIXED", "AUTO"],
  primaryAxisAlignItems: ["MIN", "MAX", "CENTER", "SPACE_BETWEEN"],
  counterAxisAlignItems: ["MIN", "MAX", "CENTER", "BASELINE"],
  textAlignHorizontal: ["LEFT", "CENTER", "RIGHT", "JUSTIFIED"],
  textAutoResize: ["NONE", "WIDTH_AND_HEIGHT", "HEIGHT", "TRUNCATE"],
};
const booleans = ["visible", "clipsContent"];
const paintKeys = ["fills", "strokes"];
const textOnly = [
  "fontName",
  "fontSize",
  "textAlignHorizontal",
  "textAutoResize",
];
const frameOnly = [
  "layoutMode",
  "primaryAxisSizingMode",
  "counterAxisSizingMode",
  "primaryAxisAlignItems",
  "counterAxisAlignItems",
  "itemSpacing",
  "paddingTop",
  "paddingBottom",
  "paddingLeft",
  "paddingRight",
  "clipsContent",
];
export const supportedProperties = [
  "name",
  ...Object.keys(numbers),
  ...Object.keys(enums),
  ...booleans,
  ...paintKeys,
  "fontName",
];
const PAINT_HELP =
  'an array of {"type":"SOLID","color":"#RRGGBB"} paints (color may also be "#RGB" or {"r":0-1,"g":0-1,"b":0-1}; optional "opacity" 0-1, "visible" boolean)';
const FONT_HELP =
  '{"family":"Inter","style":"Bold"} (style is the weight name, e.g. "Regular", "Medium", "Semi Bold", "Bold")';
const aliases = {
  fill: "fills",
  fillColor: "fills",
  backgroundColor: "fills",
  background: "fills",
  color: "fills",
  stroke: "strokes",
  strokeColor: "strokes",
  borderColor: "strokes",
  border: "strokes",
  borderWidth: "strokeWeight",
  borderRadius: "cornerRadius",
  radius: "cornerRadius",
  fontFamily: "fontName",
  fontWeight: "fontName",
  fontStyle: "fontName",
  font: "fontName",
  gap: "itemSpacing",
  spacing: "itemSpacing",
  padding: "paddingTop, paddingRight, paddingBottom and paddingLeft",
  textAlign: "textAlignHorizontal",
  characters: 'the operation-level "text" field',
  text: 'the operation-level "text" field',
  content: 'the operation-level "text" field',
};
const fieldAliases = {
  id: "target",
  nodeId: "target",
  type: "action",
  op: "action",
  parentId: "parent",
  characters: "text",
  props: "properties",
};

const own = (object, key) => Object.hasOwn(object, key);
function object(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function target(value) {
  return (
    typeof value === "string" && (nodeId.test(value) || reference.test(value))
  );
}
// Keys and values echoed in errors are clipped and JSON-quoted.
function quote(value) {
  return JSON.stringify(String(value).slice(0, 40));
}
function kind(value) {
  if (Array.isArray(value)) return "an array";
  if (value === null) return "null";
  return typeof value === "object" ? "an object" : `a ${typeof value}`;
}
function fail(path, message) {
  throw new Error(`${path} ${message}`);
}
const round = (channel) => Math.round((channel / 255) * 1e5) / 1e5;

function normaliseColor(value, path) {
  if (typeof value === "string") {
    if (!hexColor.test(value))
      fail(
        path,
        `must be "#RRGGBB", "#RGB" or {"r":0-1,"g":0-1,"b":0-1}; got ${quote(value)} (use paint "opacity" for transparency)`,
      );
    let hex = value.slice(1);
    if (hex.length === 3) hex = [...hex].map((c) => c + c).join("");
    return {
      r: round(parseInt(hex.slice(0, 2), 16)),
      g: round(parseInt(hex.slice(2, 4), 16)),
      b: round(parseInt(hex.slice(4, 6), 16)),
    };
  }
  if (!object(value))
    fail(
      path,
      `must be "#RRGGBB", "#RGB" or {"r":0-1,"g":0-1,"b":0-1}; got ${kind(value)}`,
    );
  for (const key of Object.keys(value))
    if (!["r", "g", "b"].includes(key))
      fail(
        path,
        key === "a"
          ? 'must not contain "a"; set the paint\'s "opacity" (0-1) instead'
          : `accepts only r, g, b (0-1); ${quote(key)} is not supported`,
      );
  const color = {};
  for (const key of ["r", "g", "b"]) {
    const channel = value[key];
    if (typeof channel !== "number" || !Number.isFinite(channel))
      fail(`${path}.${key}`, "is required and must be a number from 0 to 1");
    if (channel < 0 || channel > 1)
      fail(
        `${path}.${key}`,
        `must be from 0 to 1 (got ${channel}; divide 0-255 values by 255, or pass "#RRGGBB")`,
      );
    color[key] = channel;
  }
  return color;
}

function normalisePaints(value, path) {
  if (!Array.isArray(value))
    fail(path, `must be ${PAINT_HELP}; got ${kind(value)}`);
  if (value.length > 10) fail(path, "accepts at most 10 paints");
  return value.map((paint, index) => {
    const at = `${path}[${index}]`;
    if (!object(paint)) fail(at, `must be a paint object: ${PAINT_HELP}`);
    for (const key of Object.keys(paint))
      if (!["type", "color", "opacity", "visible"].includes(key))
        fail(
          at,
          `has unsupported key ${quote(key)}; a paint accepts type, color, opacity, visible`,
        );
    if (paint.type !== "SOLID")
      fail(
        `${at}.type`,
        `must be "SOLID" (gradients and images are not supported); got ${quote(paint.type)}`,
      );
    if (!own(paint, "color")) fail(`${at}.color`, `is required: ${PAINT_HELP}`);
    const result = { type: "SOLID", color: normaliseColor(paint.color, `${at}.color`) };
    if (own(paint, "opacity")) {
      if (
        typeof paint.opacity !== "number" ||
        !Number.isFinite(paint.opacity) ||
        paint.opacity < 0 ||
        paint.opacity > 1
      )
        fail(`${at}.opacity`, "must be a number from 0 to 1");
      result.opacity = paint.opacity;
    }
    if (own(paint, "visible")) {
      if (typeof paint.visible !== "boolean")
        fail(`${at}.visible`, "must be true or false");
      result.visible = paint.visible;
    }
    return result;
  });
}

function normaliseFont(value, path) {
  if (!object(value)) fail(path, `must be ${FONT_HELP}; got ${kind(value)}`);
  for (const key of Object.keys(value))
    if (!["family", "style"].includes(key))
      fail(path, `accepts only family and style; ${quote(key)} is not supported. Use ${FONT_HELP}`);
  if (typeof value.family !== "string" || !fontFamily.test(value.family))
    fail(
      `${path}.family`,
      "must be a font family name of 1-100 letters, digits, spaces or _ . & + - (e.g. \"Inter\", \"Roboto Mono\")",
    );
  if (typeof value.style !== "string" || !fontStyle.test(value.style))
    fail(
      `${path}.style`,
      'must be a style name of 1-60 letters, digits, spaces or _ . - (e.g. "Regular", "Semi Bold", "Bold Italic")',
    );
  return { family: value.family, style: value.style };
}

function unknownProperty(key, path) {
  const hint =
    key === "fontFamily" || key === "fontWeight" || key === "fontStyle" || key === "font"
      ? `use fontName: ${FONT_HELP}`
      : own(aliases, key)
        ? `use ${aliases[key]}${aliases[key] === "fills" || aliases[key] === "strokes" ? `: ${PAINT_HELP}` : ""}`
        : "it is not a supported property";
  fail(
    `${path}.${String(key).slice(0, 40)}`,
    `is not supported; ${hint}. Supported properties: ${supportedProperties.join(", ")}`,
  );
}

function normaliseProperty(key, value, base) {
  const path = `${base}.${key}`;
  if (own(numbers, key)) {
    const { min = -LIMIT, positive } = numbers[key];
    const max = numbers[key].max ?? LIMIT;
    if (typeof value !== "number" || !Number.isFinite(value))
      fail(path, `must be a number; got ${kind(value)}`);
    if (positive ? value <= 0 || value > max : value < min || value > max)
      fail(
        path,
        positive
          ? `must be greater than 0 and at most ${max}`
          : `must be from ${min} to ${max}`,
      );
    return value;
  }
  if (own(enums, key)) {
    if (!enums[key].includes(value))
      fail(path, `must be one of ${enums[key].join(", ")}; got ${quote(value)}`);
    return value;
  }
  if (key === "name") {
    if (typeof value !== "string" || value.length > 500)
      fail(path, "must be a string of at most 500 characters");
    return value;
  }
  if (booleans.includes(key)) {
    if (typeof value !== "boolean") fail(path, "must be true or false");
    return value;
  }
  if (paintKeys.includes(key)) return normalisePaints(value, path);
  if (key === "fontName") return normaliseFont(value, path);
  return unknownProperty(key, base);
}

// Validates operations and returns a normalised copy (hex colours become
// {r,g,b} 0-1). Throws an Error saying what is wrong and what is accepted.
export function validateOperations(operations) {
  if (
    !Array.isArray(operations) ||
    operations.length < 1 ||
    operations.length > 200
  )
    throw new Error("Provide 1–200 canvas operations");
  const seen = new Set();
  return operations.map((op, index) => {
    const at = `operations[${index}]`;
    if (!object(op)) fail(at, "must be an object with an action");
    if (!actions.includes(op.action))
      fail(
        `${at}.action`,
        `is not a supported canvas operation (got ${quote(op.action)}); use one of ${actions.join(", ")}`,
      );
    for (const key of Object.keys(op))
      if (!fields.includes(key))
        fail(
          `${at}.${String(key).slice(0, 40)}`,
          `is an unsupported canvas operation field; ${
            own(fieldAliases, key)
              ? `use ${fieldAliases[key]}`
              : supportedProperties.includes(key) || own(aliases, key)
                ? 'node properties go inside "properties"'
                : "it is not accepted"
          }. Fields: ${fields.join(", ")}`,
        );
    const creating = op.action.startsWith("create");
    const result = { action: op.action };
    if (creating) {
      if (typeof op.ref !== "string" || !reference.test(op.ref))
        fail(
          `${at}.ref`,
          `is required for ${op.action}: a new name for the node, 1-41 letters, digits, _ or -, starting with a letter (e.g. "card"), used as parent/target later in this call`,
        );
      if (seen.has(op.ref))
        fail(`${at}.ref`, `${quote(op.ref)} is already used in this call; refs must be unique`);
      seen.add(op.ref);
      result.ref = op.ref;
      if (op.target !== undefined)
        fail(`${at}.target`, `is not used by ${op.action}; use parent to place the new node`);
    } else {
      if (op.ref !== undefined)
        fail(`${at}.ref`, `is only for create actions; use target for ${op.action}`);
      if (!target(op.target))
        fail(
          `${at}.target`,
          `is required for ${op.action}: an existing node ID like "12:34" or a ref created earlier in this call`,
        );
    }
    for (const field of ["target", "parent"]) {
      const value = op[field];
      if (value === undefined) continue;
      if (!target(value))
        fail(
          `${at}.${field}`,
          'must be an existing node ID like "12:34" or a ref created earlier in this call',
        );
      if (!nodeId.test(value) && !seen.has(value))
        fail(
          `${at}.${field}`,
          `${quote(value)} is not a ref created earlier in this call; refs only live for one call, so use the node ID (e.g. "12:34") returned before`,
        );
      if (field === "parent" && value === op.ref)
        fail(`${at}.parent`, "cannot be the node itself");
      result[field] = value;
    }
    if (op.action === "appendChild" && op.parent === undefined)
      fail(`${at}.parent`, "is required for appendChild");
    if (op.text !== undefined) {
      if (typeof op.text !== "string" || op.text.length > 20000)
        fail(`${at}.text`, "must be a string of at most 20000 characters");
      if (["createFrame", "createRectangle", "createEllipse", "removeNode"].includes(op.action))
        fail(`${at}.text`, `is not valid for ${op.action}; text is for createText, setText or setProperties on a text node`);
      result.text = op.text;
    }
    if (op.action === "setText" && op.text === undefined)
      fail(`${at}.text`, "is required for setText");
    if (op.properties !== undefined) {
      if (!object(op.properties))
        fail(`${at}.properties`, `must be an object; got ${kind(op.properties)}`);
      const properties = {};
      for (const [key, value] of Object.entries(op.properties)) {
        const normalised = normaliseProperty(key, value, `${at}.properties`);
        const path = `${at}.properties.${key}`;
        if (textOnly.includes(key) && creating && op.action !== "createText")
          fail(path, `applies only to text nodes (createText, or setProperties on a text node), not ${op.action}`);
        if (frameOnly.includes(key) && creating && op.action !== "createFrame")
          fail(path, `applies only to frames (createFrame, or setProperties on a frame), not ${op.action}`);
        properties[key] = normalised;
      }
      result.properties = properties;
    }
    return result;
  });
}

// Interpreter failures carry this marker so the bridge can pass our own
// (fixed-vocabulary) messages through while still hiding raw Figma errors.
const failureMarker =
  /\[\[canvas-error: ([A-Za-z0-9 _.,:;'"(){}#=+&/\\-]{1,800})\]\]/;
export function canvasFailure(result) {
  for (const item of result?.content || []) {
    if (item?.type !== "text" || typeof item.text !== "string") continue;
    const match = failureMarker.exec(item.text);
    if (match) return match[1].replaceAll("\\", "");
  }
  return undefined;
}

export function canvasCode(operations) {
  const normalised = validateOperations(operations);
  const code = `const operations = ${JSON.stringify(normalised)};
const references = new Map();
const DEFAULT_FONT = { family: 'Inter', style: 'Regular' };
const TEXT_ONLY = ${JSON.stringify(textOnly)};
function problem(reason) { const error = new Error(reason); error.canvasReason = reason; return error; }
async function resolve(value) {
  if (references.has(value)) return references.get(value);
  const node = await figma.getNodeByIdAsync(value.replace('-', ':'));
  if (!node || node.type === 'DOCUMENT') throw problem('node ' + value + ' is not in this file');
  return node;
}
async function load(font) {
  try { await figma.loadFontAsync(font); }
  catch (error) { throw problem('font family ' + JSON.stringify(font.family) + ' style ' + JSON.stringify(font.style) + ' could not be loaded; check the spelling and that the font is available to this file (Inter styles include Regular, Medium, Semi Bold, Bold)'); }
}
async function apply(operation) {
  const properties = operation.properties || {};
  const font = properties.fontName;
  let node;
  if (operation.action === 'createFrame') node = figma.createFrame();
  else if (operation.action === 'createRectangle') node = figma.createRectangle();
  else if (operation.action === 'createEllipse') node = figma.createEllipse();
  else if (operation.action === 'createText') {
    await load(DEFAULT_FONT);
    if (font) await load(font);
    node = figma.createText();
    node.fontName = font || DEFAULT_FONT;
  } else node = await resolve(operation.target);
  if (operation.ref) references.set(operation.ref, node);
  if (operation.action === 'removeNode') {
    if (node.type === 'PAGE') throw problem('pages cannot be removed');
    node.remove(); return;
  }
  if (operation.parent) {
    const parent = await resolve(operation.parent);
    if (typeof parent.appendChild !== 'function') throw problem('parent ' + operation.parent + ' is a ' + parent.type + ' and cannot contain children');
    parent.appendChild(node);
  }
  const isText = node.type === 'TEXT';
  if (!isText && (operation.text !== undefined || TEXT_ONLY.some((key) => properties[key] !== undefined))) throw problem('text and font properties apply only to text nodes; this node is a ' + node.type);
  if (isText && font && operation.action !== 'createText') { await load(font); node.fontName = font; }
  if (isText && (operation.text !== undefined || properties.fontSize !== undefined)) {
    if (typeof node.fontName !== 'object') throw problem('this text node mixes fonts; include fontName in the same operation to set text or fontSize');
    await load(node.fontName);
  }
  if (operation.text !== undefined) node.characters = operation.text;
  if (properties.width !== undefined || properties.height !== undefined) node.resize(properties.width ?? node.width, properties.height ?? node.height);
  for (const [key, value] of Object.entries(properties)) if (key !== 'width' && key !== 'height' && key !== 'fontName') node[key] = value;
}
for (let index = 0; index < operations.length; index++) {
  const operation = operations[index];
  try { await apply(operation); }
  catch (error) {
    const label = (operation.action + ' ' + (operation.ref || operation.target || '')).trim();
    const reason = error && error.canvasReason ? error.canvasReason : 'Figma rejected it; check each property applies to this node type (auto-layout keys need a frame)';
    const applied = index === 0 ? 'nothing was applied' : 'operations 0-' + (index - 1) + ' were already applied';
    throw new Error('[[canvas-error: operation #' + index + ' (' + label + ') failed: ' + reason + '; ' + applied + ']]');
  }
}
return { nodes: Array.from(references, ([ref,node]) => ({ref,id:node.id,name:node.name})) };`;
  if (code.length > 50000) throw new Error("Canvas operation payload is too large; split it into smaller calls");
  return code;
}

// ---- MCP schema -----------------------------------------------------------
const colorSchema = {
  description: 'Hex "#RRGGBB" / "#RGB", or {r,g,b} with each channel 0-1 (NOT 0-255).',
  anyOf: [
    { type: "string", pattern: hexColor.source },
    {
      type: "object",
      additionalProperties: false,
      required: ["r", "g", "b"],
      properties: Object.fromEntries(
        ["r", "g", "b"].map((key) => [key, { type: "number", minimum: 0, maximum: 1 }]),
      ),
    },
  ],
};
const paintsSchema = (what) => ({
  type: "array",
  maxItems: 10,
  description: `${what} as SOLID paints, e.g. [{"type":"SOLID","color":"#2563EB"}] or [{"type":"SOLID","color":{"r":0.15,"g":0.39,"b":0.92},"opacity":0.8}]. Gradients/images are not supported.`,
  items: {
    type: "object",
    additionalProperties: false,
    required: ["type", "color"],
    properties: {
      type: { type: "string", enum: ["SOLID"] },
      color: colorSchema,
      opacity: { type: "number", minimum: 0, maximum: 1 },
      visible: { type: "boolean" },
    },
  },
});
function numberSchema(key) {
  const { min = -LIMIT, positive } = numbers[key];
  const schema = { type: "number", maximum: numbers[key].max ?? LIMIT };
  if (positive) schema.exclusiveMinimum = 0;
  else schema.minimum = min;
  return schema;
}
const propertyNotes = {
  x: "Position relative to the parent (ignored inside auto layout).",
  rotation: "Degrees.",
  opacity: "Node opacity 0-1.",
  cornerRadius: "Frames and rectangles.",
  fontSize: "Text nodes only.",
  itemSpacing: "Auto-layout gap between children (frames only).",
  layoutMode: "Auto layout (frames only). HORIZONTAL/VERTICAL stack children.",
  primaryAxisSizingMode: "AUTO hugs the children along the layout direction (frames only).",
  counterAxisSizingMode: "AUTO hugs the children across the layout direction (frames only).",
  textAlignHorizontal: "Text nodes only.",
  textAutoResize: "Text nodes only. WIDTH_AND_HEIGHT grows the box to fit the text.",
};
const propertiesSchema = {
  type: "object",
  additionalProperties: false,
  description:
    'Node properties. Colours go in fills/strokes, never "fill", "backgroundColor" or "color". Fonts go in fontName, never "fontFamily"/"fontWeight". Text content goes in the operation-level "text" field. Auto-layout keys (layoutMode, padding*, itemSpacing, *AxisSizingMode, *AxisAlignItems, clipsContent) apply to frames; fontName, fontSize, textAlignHorizontal, textAutoResize apply to text.',
  properties: {
    name: { type: "string", maxLength: 500, description: "Layer name." },
    ...Object.fromEntries(
      Object.keys(numbers).map((key) => [
        key,
        propertyNotes[key]
          ? { ...numberSchema(key), description: propertyNotes[key] }
          : numberSchema(key),
      ]),
    ),
    ...Object.fromEntries(
      Object.entries(enums).map(([key, values]) => [
        key,
        propertyNotes[key]
          ? { type: "string", enum: values, description: propertyNotes[key] }
          : { type: "string", enum: values },
      ]),
    ),
    visible: { type: "boolean" },
    clipsContent: { type: "boolean", description: "Frames only." },
    fills: paintsSchema("Fill colours"),
    strokes: paintsSchema("Stroke colours (set strokeWeight too)"),
    fontName: {
      type: "object",
      additionalProperties: false,
      required: ["family", "style"],
      description:
        'Text nodes only, e.g. {"family":"Inter","style":"Bold"}. style is the weight name: "Regular", "Medium", "Semi Bold", "Bold", "Italic", "Bold Italic". Default is Inter Regular.',
      properties: {
        family: { type: "string", minLength: 1, maxLength: 100, pattern: fontFamily.source },
        style: { type: "string", minLength: 1, maxLength: 60, pattern: fontStyle.source },
      },
    },
  },
};

const EXAMPLE = JSON.stringify([
  {
    action: "createFrame",
    ref: "btn",
    properties: {
      name: "Button/Primary",
      layoutMode: "HORIZONTAL",
      primaryAxisSizingMode: "AUTO",
      counterAxisSizingMode: "AUTO",
      primaryAxisAlignItems: "CENTER",
      counterAxisAlignItems: "CENTER",
      paddingLeft: 20,
      paddingRight: 20,
      paddingTop: 10,
      paddingBottom: 10,
      itemSpacing: 8,
      cornerRadius: 8,
      fills: [{ type: "SOLID", color: "#2563EB" }],
    },
  },
  {
    action: "createText",
    ref: "label",
    parent: "btn",
    text: "Continue",
    properties: {
      fontName: { family: "Inter", style: "Bold" },
      fontSize: 14,
      fills: [{ type: "SOLID", color: "#FFFFFF" }],
    },
  },
]);

export const canvasTool = {
  name: "edit_canvas",
  title: "Edit Figma Canvas",
  description:
    "Create and edit frames, rectangles, ellipses, text and auto layout in an approved Figma file using up to 200 data-only operations per call; batch a whole component into one call. " +
    "Create actions (createFrame, createRectangle, createEllipse, createText) REQUIRE a unique `ref`; later operations in the SAME call use that ref as `parent`/`target`. Refs last for one call: the result returns {ref,id} pairs, so use node IDs like \"12:34\" in later calls. Nodes without a parent go on the current page. " +
    "Colours: fills/strokes are arrays of SOLID paints; color is \"#RRGGBB\" or {r,g,b} 0-1. Fonts: fontName {family, style} on text nodes (default Inter Regular). " +
    `Example (button frame with a fill and a bold label in auto layout): ${EXAMPLE}. ` +
    "Operations apply in order and may partially apply before a later failure; inspect before retrying. JavaScript, external libraries, images and account operations are not accepted.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["fileKey", "operations"],
    properties: {
      fileKey: { type: "string" },
      operations: {
        type: "array",
        minItems: 1,
        maxItems: 200,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["action"],
          properties: {
            action: {
              type: "string",
              enum: actions,
              description:
                "create* makes a node (needs ref); setProperties/setText/appendChild/removeNode act on target.",
            },
            ref: {
              type: "string",
              pattern: reference.source,
              description:
                'Required for createFrame/createRectangle/createEllipse/createText: a unique name for the new node in this call, e.g. "card". Not used by other actions.',
            },
            target: {
              type: "string",
              description:
                'Required for setProperties, setText, appendChild, removeNode: an existing node ID like "12:34", or a ref created earlier in this call.',
            },
            parent: {
              type: "string",
              description:
                "Node ID or earlier ref to place the node inside (required for appendChild). Children of an auto-layout frame are stacked by it.",
            },
            text: {
              type: "string",
              maxLength: 20000,
              description:
                "Text content for createText/setText (or setProperties on a text node).",
            },
            properties: propertiesSchema,
          },
        },
      },
    },
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: false,
  },
};
