// Select catalogue calls in drawn labels, not credits or text that looks like code.
import {readdirSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import {parseSync} from 'vite';

function* nodes(value, scopes, locals) {
  if (Array.isArray(value)) {
    for (const child of value) yield* nodes(child, scopes, locals);
  } else if (value && typeof value.type === 'string') {
    if (scopes) {
      // Only preceding const bindings in the same lexical body; no outer scopes or mutable dataflow.
      if (/^(?:Program|BlockStatement)$/.test(value.type)) {
        locals = new Map();
        for (const {kind, declarations} of value.body) if (kind === 'const')
          for (const {id, init} of declarations) if (id.type === 'Identifier' && init) locals.set(id.name, init);
      } else if (/^(?:Function|ArrowFunction|For|Switch|Catch|Class|StaticBlock)/.test(value.type)) locals = undefined;
      scopes.set(value, locals);
    }
    yield value;
    // TemplateElement has no expression children; TemplateLiteral has real expression nodes.
    for (const child of Object.values(value)) yield* nodes(child, scopes, locals);
  }
}

const literal = node => node?.type === 'Literal' && typeof node.value === 'string' ? node.value : null;
function propertyName(node) {
  if (node.type !== 'Property') return null;
  return !node.computed && node.key.type === 'Identifier' ? node.key.name : literal(node.key);
}

function labelKeys(program) {
  const fields = new Set(), keys = new Set(), features = [];
  const scopes = new WeakMap();
  const syntax = [...nodes(program, scopes)];
  function collect(expression, includeFields = false) {
    const locals = scopes.get(expression);
    while (expression?.type === 'Identifier') {
      const init = locals?.get(expression.name);
      if (!init || init.end > expression.start) return; // no forward references or cycles
      expression = init;
    }
    for (const node of nodes(expression)) {
      if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 't') {
        const key = literal(node.arguments[0]);
        if (key !== null) keys.add(key);
      }
      if (includeFields && node.type === 'ArrayExpression' && literal(node.elements[0]) === 'get') {
        const name = literal(node.elements[1]);
        if (name !== null) fields.add(name);
      }
    }
  }
  for (const node of syntax) {
    const name = propertyName(node);
    if ((name !== 'layout' && name !== 'properties') || node.value.type !== 'ObjectExpression') continue;
    if (name === 'layout') {
      for (const prop of node.value.properties) if (propertyName(prop) === 'text-field') collect(prop.value, true);
    } else {
      features.push(...node.value.properties);
    }
  }
  // Current GeoJSON fallback: a same-module field read by a label's ['get', field].
  // This is not inter-module or assignment dataflow analysis.
  for (const prop of features) if (fields.has(propertyName(prop))) collect(prop.value);
  return keys;
}

try {
  const keys = new Set();
  for (const file of readdirSync(process.argv[2]).filter(name => name.endsWith('.ts')).sort()) {
    const path = join(process.argv[2], file);
    const {program, errors} = parseSync(path, readFileSync(path, 'utf8'));
    if (errors.length) throw new Error(`${path}: ${errors[0].message}`);
    for (const key of labelKeys(program)) keys.add(key);
  }
  console.log(JSON.stringify([...keys].sort()));
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}
