exports.requestUrl = async ({ url }) => {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`HTTP ${r.status} ${url}`);
  const buf = await r.arrayBuffer();
  const text = new TextDecoder().decode(buf);
  return { arrayBuffer: buf, text, get json() { return JSON.parse(text); } };
};
exports.ItemView = class ItemView {};
exports.Component = class Component {};
exports.Modal = class Modal {};

exports.TFile = class TFile {};
exports.TFolder = class TFolder {};
exports.normalizePath = (path) => path.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
exports.getFrontMatterInfo = (text) => {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  return match ? { exists: true, frontmatter: match[1] } : { exists: false, frontmatter: "" };
};
exports.parseYaml = (text) => require("yaml").parse(text);
