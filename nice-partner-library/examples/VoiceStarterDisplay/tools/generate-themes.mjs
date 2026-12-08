// Regenerate the combined Arduino UI from the editable dark project and the
// AI_Light palette. Pass the paths to the NICE GFX compiler and Studio assets.
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const [compilerFile,assets] = process.argv.slice(2);
if (!compilerFile || !assets) throw Error('Usage: node tools/generate-themes.mjs <html-ui/src/index.js> <studio/public>');
const {compileProject,FONT_CATALOG} = await import(pathToFileURL(path.resolve(compilerFile)).href);
const root = path.resolve(import.meta.dirname,'..');
const dark = JSON.parse(await fs.readFile(path.join(root,'data/project.gfx.json'),'utf8'));
const colors = {
  '#101211':'#f3f3ee', '#f3f3ee':'#111411', '#adb3a9':'#50594f', '#ffa686':'#a73315',
  '#181c19':'#e9eae3', '#ff5b2b':'#ff5b2b', '#434943':'#cacfc6', '#c6cec3':'#3c493e',
  '#333a34':'#d7dcd2', '#222723':'#e2e6de'
};
const lightColors = text => text.replace(/#[a-fA-F0-9]{6}\b/g, color => colors[color.toLowerCase()] ?? color);
const light = structuredClone(dark);
light.name = light.name.replace(/Dark$/,'Light');
for (const page of light.pages) {
  page.html = lightColors(page.html).replaceAll('data-media="tp-ribbon"','data-media="tp-ribbon-light"');
  page.css = lightColors(page.css);
}
light.navigation = JSON.parse(lightColors(JSON.stringify(light.navigation)));
if (!dark.media.some(m=>m.id==='tp-ribbon-light')) throw Error('Missing original light ribbon asset');
const fontBinaries = Object.fromEntries(await Promise.all(FONT_CATALOG.filter(f=>!f.asciiOnly).map(async f=>[
  f.id, new Uint8Array(await fs.readFile(path.join(assets,f.asset)))
])));
const results=[dark,light].map(p=>compileProject(p,{fontBinaries}));
for (const result of results) if (!result.ok || result.diagnostics.length) throw Error(JSON.stringify(result.diagnostics));

// Share equal compiler declarations, including font bitmaps, icon masks,
// animation points and the action tables. Changed declarations and their
// dependants get a second flash-resident copy. Nothing is allocated on switch.
function splitProject(header) {
  const start='inline const nice_gfx::htmlui::ProjectDesc &project() {';
  const end='  return resource;\n}';
  const a=header.indexOf(start), b=header.indexOf(end,a);
  if(a<0 || b<0) throw Error('Unsupported UI compiler output: project function');
  return {prefix:header.slice(0,a), body:header.slice(a+start.length,b), suffix:header.slice(b+end.length)};
}
function declarations(body) {
  const re=/^  (?:alignas\(\d+\) )?static (?:const|constexpr) [^\n=]+?\b([a-zA-Z_]\w*)(?:\[[^\]]*\])?(?: PROGMEM)? = [\s\S]*?;$/gm;
  return [...body.matchAll(re)].map(m=>({name:m[1], text:m[0], index:m.index}));
}
function rename(text, names) {
  if (!names.size) return text;
  // Preserve every compiled string literal, even when it contains a symbol.
  return text.replace(/"(?:\\.|[^"\\])*"|[A-Za-z_]\w*/g,token => names.has(token) ? token+'_light' : token);
}
function mergeProject(d,l) {
  const left=declarations(d), right=declarations(l), changed=new Set();
  if(!left.length || left.length!==right.length) throw Error('Incompatible theme declarations');
  let output='', darkEnd=0, lightEnd=0;
  for(let i=0;i<left.length;i++) {
    const a=left[i], b=right[i];
    const trivia=d.slice(darkEnd,a.index);
    if(a.name!==b.name || trivia!==l.slice(lightEnd,b.index)) throw Error('Unexpected resource divergence at '+a.name);
    output += trivia + a.text;
    if(a.text!==b.text || (changed.size && a.text!==rename(b.text,changed))) {
      // Font/bitmap/icon storage must stay unique. This catches accidental
      // additional glyphs, icons or geometry when editing only one theme.
      if(/^(?:font_|icon_)/.test(a.name)) throw Error('Themes cannot share '+a.name);
      changed.add(a.name);
      output += '\n'+rename(b.text,changed);
    }
    darkEnd=a.index+a.text.length;
    lightEnd=b.index+b.text.length;
  }
  if(d.slice(darkEnd)!==l.slice(lightEnd) || !changed.has('resource')) throw Error('Incomplete palette merge');
  return output+d.slice(darkEnd)+'  return light ? resource_light : resource;\n}';
}
function splitNavigation(tail) {
  const start='inline const nice_gfx::htmlui::NavigationDesc *navigationConfig() {';
  const before=tail.indexOf(start), end=tail.indexOf('\n}',before);
  if(before<0 || end<0) throw Error('Unsupported UI compiler output: navigation function');
  return {before:tail.slice(0,before), body:tail.slice(before+start.length,end), after:tail.slice(end+2)};
}
const [d,l]=results.map(r=>splitProject(r.uiHeader));
const darkNav=splitNavigation(d.suffix), lightNav=splitNavigation(l.suffix);
if(d.prefix!==l.prefix || darkNav.before!==lightNav.before || darkNav.after!==lightNav.after)
  throw Error('Themes must share their fonts, media bank, bindings and behavior');
const navigation = darkNav.body===lightNav.body ? darkNav.body :
  '\n  if (light) {'+lightNav.body+'\n  }'+darkNav.body;
const tail=darkNav.after.replace('load(View &view)', 'load(View &view, bool light = false)')
                        .replace('view.mount(project())','view.mount(project(light))')
                        .replace('view.configureNavigation(navigationConfig())','view.configureNavigation(navigationConfig(light))');
const header = d.prefix+'inline const nice_gfx::htmlui::ProjectDesc &project(bool light = false) {'+
  mergeProject(d.body,l.body)+darkNav.before+'inline const nice_gfx::htmlui::NavigationDesc *navigationConfig(bool light = false) {'+
  navigation+'\n}'+tail;
const data=path.join(root,'data');
await fs.writeFile(path.join(data,'project-light.gfx.json'),JSON.stringify(light,null,2)+'\n');
for(const [index,page] of dark.pages.entries()) {
  const file=path.join(data,'ui','page-'+(index+1));
  await fs.writeFile(file+'.html',page.html);
  await fs.writeFile(file+'.css',page.css);
}
await fs.writeFile(path.join(root,'ui.h'),header);
const reportFile=path.join(data,'build-report.json'), report=JSON.parse(await fs.readFile(reportFile,'utf8'));
report.stats=results[0].stats;
report.flashBudget.exportedMediaBytes=report.stats.mediaBytes;
report.flashBudget.linkedResourceBytesLowerBound=report.stats.fontBytes+report.stats.mediaBytes+report.stats.iconBytes;
report.flashBudget.estimatedResourceBytes=report.stats.estimatedResourceBytes;
report.theme={lightSource:'project-light.gfx.json', fontsShared:true, colors, media:['tp-ribbon','tp-ribbon-light'],
  estimatedSingleThemeBytes:results.map(r=>r.stats.estimatedResourceBytes),
  note:'Single-theme estimates include both JPEGs. Combined firmware also links alternate page and shape descriptors.'};
await fs.writeFile(reportFile,JSON.stringify(report,null,2)+'\n');
console.log('Generated both themes from '+dark.pages.length+' common routes, '+results[0].stats.nodes+' nodes per theme.');
