#!/usr/bin/env node
// 由 schema/browser-contract.schema.json 生成 TS 类型与 Rust DTO。
// 用法：node scripts/generate.mjs [--check]。本地运行，不访问网络。
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(here, '..');
const repoRoot = resolve(pkgRoot, '..', '..');
const schemaPath = join(pkgRoot, 'schema', 'browser-contract.schema.json');
const tsOut = join(pkgRoot, 'src', 'generated.ts');
const rsOut = join(repoRoot, 'src-tauri', 'src', 'browser', 'dto.rs');
const check = process.argv.includes('--check');

const schema = JSON.parse(readFileSync(schemaPath, 'utf8'));
const entries = Object.entries(schema.types);

const pascal = (value) => value.charAt(0).toUpperCase() + value.slice(1);
const snake = (value) => value.replace(/[A-Z]/g, (ch) => `_${ch.toLowerCase()}`);

// ---------- TypeScript ----------
function tsType(spec) {
  if (spec.ref) return spec.ref;
  if (spec.const !== undefined) return JSON.stringify(spec.const);
  if (spec.array) return `${tsType(spec.array)}[]`;
  if (spec.record) return `Record<string, ${tsType(spec.record)}>`;
  switch (spec.t) {
    case 'string':
      return 'string';
    case 'integer':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'JsonValue':
      return 'JsonValue';
    case 'JsonObject':
      return 'JsonObject';
    default:
      throw new Error(`未知类型 ${JSON.stringify(spec)}`);
  }
}

function genTs() {
  const lines = [
    '// @generated 由 packages/browser-contract/scripts/generate.mjs 生成，勿手工修改。',
    '',
    'export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };',
    'export type JsonObject = { [key: string]: JsonValue };',
    '',
    `export const PROTOCOL_VERSION = ${schema.protocolVersion};`,
    `export const ENDPOINT_ORIGIN = ${JSON.stringify(schema.endpoint.origin)};`,
    `export const ENDPOINT_BASE = ${JSON.stringify(schema.endpoint.origin + schema.endpoint.base)};`,
    `export const LIMITS = ${JSON.stringify(schema.limits)} as const;`,
    '',
  ];
  for (const [name, def] of entries) {
    if (def.kind === 'enum') {
      lines.push(`export type ${name} = ${def.values.map((v) => JSON.stringify(v)).join(' | ')};`);
    } else {
      lines.push(`export interface ${name} {`);
      for (const [field, spec] of Object.entries(def.fields)) {
        lines.push(`  ${field}${spec.optional ? '?' : ''}: ${tsType(spec)};`);
      }
      lines.push('}');
    }
    lines.push('');
  }
  lines.push(`export const SCHEMA_TYPES = ${JSON.stringify(schema.types)} as const;`);
  lines.push('');
  lines.push(
    `export type SchemaTypeName = ${entries.map(([n]) => JSON.stringify(n)).join(' | ')};`,
  );
  lines.push('');
  return lines.join('\n');
}

// ---------- Rust ----------
function rsType(spec) {
  if (spec.ref) return spec.ref;
  if (spec.const !== undefined) return 'String';
  if (spec.array) return `Vec<${rsType(spec.array)}>`;
  if (spec.record) return `BTreeMap<String, ${rsType(spec.record)}>`;
  switch (spec.t) {
    case 'string':
      return 'String';
    case 'integer':
      return 'i64';
    case 'boolean':
      return 'bool';
    case 'JsonValue':
      return 'Value';
    case 'JsonObject':
      return 'Map<String, Value>';
    default:
      throw new Error(`未知类型 ${JSON.stringify(spec)}`);
  }
}

function rsChecks(expr, spec, label, out, isRef) {
  const target = isRef ? expr : `&${expr}`;
  if (spec.ref) {
    if (schema.types[spec.ref].kind === 'object') out.push(`${expr}.validate()?;`);
    return;
  }
  if (spec.const !== undefined) {
    out.push(
      `if ${expr} != ${JSON.stringify(spec.const)} { return Err(format!("{} 取值无效", ${JSON.stringify(label)})); }`,
    );
    return;
  }
  if (spec.array) {
    if (spec.maxItems !== undefined)
      out.push(
        `if ${expr}.len() > ${spec.maxItems} { return Err(format!("{} 数量超限", ${JSON.stringify(label)})); }`,
      );
    if (spec.minItems !== undefined)
      out.push(
        `if ${expr}.len() < ${spec.minItems} { return Err(format!("{} 数量不足", ${JSON.stringify(label)})); }`,
      );
    const inner = [];
    rsChecks('item', spec.array, label, inner, true);
    if (inner.length) out.push(`for item in ${expr}.iter() {`, ...inner, '}');
    return;
  }
  if (spec.record) {
    out.push(
      `if ${expr}.len() > 64 { return Err(format!("{} 数量超限", ${JSON.stringify(label)})); }`,
      `for key in ${expr}.keys() { if key.chars().count() > 64 { return Err(format!("{} 键过长", ${JSON.stringify(label)})); } }`,
    );
    const inner = [];
    rsChecks('item', spec.record, label, inner, true);
    if (inner.length) out.push(`for item in ${expr}.values() {`, ...inner, '}');
    return;
  }
  if (spec.t === 'string') {
    if (spec.maxChars !== undefined)
      out.push(
        `if ${expr}.chars().count() > ${spec.maxChars} { return Err(format!("{} 过长", ${JSON.stringify(label)})); }`,
      );
    if (spec.minChars !== undefined)
      out.push(
        `if ${expr}.chars().count() < ${spec.minChars} { return Err(format!("{} 过短", ${JSON.stringify(label)})); }`,
      );
  }
  if (spec.t === 'integer' && spec.min !== undefined) {
    out.push(
      `if ${isRef ? '*' : ''}${expr} < ${spec.min} { return Err(format!("{} 取值无效", ${JSON.stringify(label)})); }`,
    );
  }
  void target;
}

function genRs() {
  const lines = [
    '// @generated 由 packages/browser-contract/scripts/generate.mjs 生成，勿手工修改。',
    '',
    '#![allow(dead_code)]',
    '',
    'use serde::{Deserialize, Serialize};',
    'use serde_json::{Map, Value};',
    'use std::collections::BTreeMap;',
    '',
    `pub const PROTOCOL_VERSION: u32 = ${schema.protocolVersion};`,
    `pub const ENDPOINT_ORIGIN: &str = ${JSON.stringify(schema.endpoint.origin)};`,
    `pub const ENDPOINT_BASE_PATH: &str = ${JSON.stringify(schema.endpoint.base)};`,
  ];
  for (const [key, value] of Object.entries(schema.limits)) {
    lines.push(`pub const ${snake(key).toUpperCase()}: usize = ${value};`);
  }
  lines.push('');
  for (const [name, def] of entries) {
    if (def.kind === 'enum') {
      lines.push('#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]');
      lines.push('pub enum ' + name + ' {');
      for (const v of def.values) {
        lines.push(`    #[serde(rename = ${JSON.stringify(v)})]`, `    ${pascal(v)},`);
      }
      lines.push('}', '');
      lines.push(
        `impl ${name} {`,
        '    pub fn as_str(&self) -> &' + "'static str {",
        '        match self {',
      );
      for (const v of def.values)
        lines.push(`            Self::${pascal(v)} => ${JSON.stringify(v)},`);
      lines.push('        }', '    }', '}', '');
      continue;
    }
    lines.push('#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]');
    lines.push('#[serde(rename_all = "camelCase", deny_unknown_fields)]');
    lines.push(`pub struct ${name} {`);
    for (const [field, spec] of Object.entries(def.fields)) {
      const rustName = snake(field);
      const ty = rsType(spec);
      if (spec.optional) {
        lines.push(
          '    #[serde(default, skip_serializing_if = "Option::is_none")]',
          `    pub ${rustName}: Option<${ty}>,`,
        );
      } else {
        lines.push(`    pub ${rustName}: ${ty},`);
      }
    }
    lines.push('}', '');
    lines.push(`impl ${name} {`, '    pub fn validate(&self) -> Result<(), String> {');
    for (const [field, spec] of Object.entries(def.fields)) {
      const rustName = snake(field);
      const inner = [];
      if (spec.optional) {
        rsChecks('value', spec, field, inner, true);
        if (inner.length)
          lines.push(
            `        if let Some(value) = &self.${rustName} {`,
            ...inner.map((l) => '            ' + l),
            '        }',
          );
      } else {
        rsChecks(`self.${rustName}`, spec, field, inner, false);
        lines.push(...inner.map((l) => '        ' + l));
      }
    }
    lines.push('        Ok(())', '    }', '}', '');
  }
  return lines.join('\n');
}

function format(tool, args, text) {
  try {
    return execFileSync(tool, args, { input: text, encoding: 'utf8', cwd: repoRoot });
  } catch {
    return text;
  }
}

function formatTs(text) {
  const bin = join(repoRoot, 'node_modules', '.bin', 'prettier');
  if (!existsSync(bin)) return text;
  return format(bin, ['--stdin-filepath', tsOut], text);
}

function formatRs(text) {
  return format('rustfmt', ['--edition', '2021', '--emit', 'stdout'], text);
}

const outputs = [
  [tsOut, formatTs(genTs())],
  [rsOut, formatRs(genRs())],
];

let drift = false;
for (const [path, text] of outputs) {
  if (check) {
    if (!existsSync(path) || readFileSync(path, 'utf8') !== text) {
      drift = true;
      console.error(`契约生成物已过期：${path.replace(repoRoot + '/', '')}`);
    }
  } else {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
}
if (check && drift) process.exit(1);
if (check) console.log('契约生成物与 schema 一致');
