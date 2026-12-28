#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'HELP'
Install Forge Kit for macOS (Codex-first).

Usage: install.sh [options]
  --version <version>  Release version (FORGE_VERSION; default: latest)
  --prefix <path>      Installation root (FORGE_HOME; default: ~/.local/share/forge-kit)
  --bin-dir <path>     Directory for forge (FORGE_BIN_DIR; default: ~/.local/bin)
  --local <tarball>    Install a local portable archive without downloads
  --sha256 <file>      Checksum file (default: <tarball>.sha256 for --local)
  --install-codex-skill  Install the global $forge-kit Skill without asking
  --skip-codex-skill     Skip the global Skill without asking; preserve it during uninstall
  --uninstall          Remove this installation's managed files and unmodified global Skill
  --help               Show this help

By default, ask on an interactive terminal after portable installation.
CI and non-interactive installations skip the optional Skill.

Requires macOS, Git, and Bun >= 1.4.4. OpenAI Codex is required for the
workbench workflow.
HELP
}

version="${FORGE_VERSION:-}"
prefix="${FORGE_HOME:-$HOME/.local/share/forge-kit}"
bin_dir="${FORGE_BIN_DIR:-$HOME/.local/bin}"
archive=""
checksum=""
uninstall=false
skill_choice=""
die() { printf 'Install failed: %s\n' "$*" >&2; exit 1; }
while [[ $# -gt 0 ]]; do
  case "$1" in
    --help|-h) usage; exit 0 ;;
    --uninstall) uninstall=true; shift ;;
    --install-codex-skill|--skip-codex-skill)
      [[ -z "$skill_choice" || "$skill_choice" == "$1" ]] || die "Conflicting --install-codex-skill and --skip-codex-skill"
      skill_choice="$1"; shift ;;
    --version|--prefix|--bin-dir|--local|--sha256)
      [[ $# -ge 2 && -n "$2" && "$2" != --* ]] || die "Missing value for $1"
      case "$1" in
        --version) version="$2" ;;
        --prefix) prefix="$2" ;;
        --bin-dir) bin_dir="$2" ;;
        --local) archive="$2" ;;
        --sha256) checksum="$2" ;;
      esac
      shift 2 ;;
    *) die "Unknown option: $1" ;;
  esac
done

[[ "$(uname -s)" == Darwin ]] || die "Forge Kit supports macOS (Darwin) only."
command -v git >/dev/null || die "Git is required. Install with xcode-select --install."
git --version >/dev/null 2>&1 || die "Git is required and must be usable. Install with xcode-select --install."
command -v bun >/dev/null || die "Bun >= 1.4.4 is required. See https://bun.sh/docs/installation."
printf '%s\n' 'OpenAI Codex is required for the Forge Kit workbench workflow.'

# Keep the portable installer standalone, including when Bash reads it from stdin.
exec bun - "$version" "$prefix" "$bin_dir" "$archive" "$checksum" "$uninstall" "$skill_choice" <<'TS'
import * as fs from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
// BEGIN GENERATED GLOBAL SKILL
const skillHelpers = (() => { const module = { exports: {} }; const exports = module.exports;
// @bun @bun-cjs
(function(exports, require, module, __filename, __dirname) {var Ae=Object.create;var{getPrototypeOf:Ke,defineProperty:Z,getOwnPropertyNames:xe,getOwnPropertyDescriptor:Me}=Object,ue=Object.prototype.hasOwnProperty;function we(e){return this[e]}var We,ze,G=(e,t,r)=>{var n=e!=null&&typeof e==="object";if(n){var s=t?We??=new WeakMap:ze??=new WeakMap,o=s.get(e);if(o)return o}r=e!=null?Ae(Ke(e)):{};let i=t||!e||!e.__esModule||!ue.call(e,"default")?Z(r,"default",{value:e,enumerable:!0}):r;if(e&&typeof e==="object"||typeof e==="function"){for(let a of xe(e))if(!ue.call(i,a))Z(i,a,{get:we.bind(e,a),enumerable:!0})}if(n)s.set(e,i);return i},Ue=(e)=>{var t=(ve??=new WeakMap).get(e),r;if(t)return t;if(t=Z({},"__esModule",{value:!0}),e&&typeof e==="object"||typeof e==="function"){for(var n of xe(e))if(!ue.call(t,n))Z(t,n,{get:we.bind(e,n),enumerable:!(r=Me(e,n))||r.enumerable})}return ve.set(e,t),t},ve;var je=(e)=>e;function Je(e,t){this[e]=je.bind(null,t)}var Ye=(e,t)=>{for(var r in t)Z(e,r,{get:t[r],enumerable:!0,configurable:!0,set:Je.bind(t,r)})};var et={};Ye(et,{directoryPath:()=>U,globalSkill:()=>Re,hash:()=>H,probeCodex:()=>Le,readReleaseFile:()=>$e,validateSkillMetadata:()=>Q});module.exports=Ue(et);var ie=G(require("fs"),1),W=require("path");var be=require("crypto");var T=G(require("fs"),1),He;function qe(e,t="entry"){He?.path(e,t)}function ke(e){return(t,r)=>{if(typeof t==="string")qe(t);return Reflect.apply(e,T,[t,r])}}var nt=Object.assign(ke(T.realpathSync),{native:ke(T.realpathSync.native)});function Xe(){return be.createHash("sha256")}function H(e){return Xe().update(e).digest("hex")}function S(e,t){if(!e)throw Error(t)}var pe=/^v\d+\.\d+\.\d+$/;function U(e){let t=W.resolve(e);function r(n){if(n==="/")return n;let s=r(W.dirname(n)),o=W.join(s,W.basename(n)),i=ie.lstatSync(o,{throwIfNoEntry:!1});if(i?.isSymbolicLink())return S(["/var","/tmp","/etc"].includes(o),`Unexpected directory symlink: ${o}`),ie.realpathSync(o);return S(!i||i.isDirectory(),`Expected a directory: ${o}`),o}return r(t)}function Q(e){let t=new TextDecoder("utf-8",{fatal:!0}).decode(e),r=/^---\r?\nname: forge-kit\r?\ndescription: ("[^\r\n]+")\r?\n---\r?\n([\s\S]+)$/.exec(t);S(r&&JSON.parse(r[1]).trim()&&r[2].trim(),"Invalid global Skill metadata or body")}var k=G(require("fs"),1),B=require("path"),Ee=require("crypto"),De=require("os");var O=G(require("fs"),1),E=require("path"),Oe=require("os");var C="forge-kit",ye=O.constants.O_RDONLY|O.constants.O_DIRECTORY|O.constants.O_NOFOLLOW,V=O.constants.O_RDONLY|O.constants.O_NOFOLLOW|O.constants.O_NONBLOCK;function I(e,t){return!!e&&!!t&&e.dev===t.dev&&e.ino===t.ino}function D(e){return O.lstatSync(e,{bigint:!0,throwIfNoEntry:!1})}function N(e){return O.fstatSync(e,{bigint:!0})}function q(e){return Number(e.mode&0o7777n)}class ee extends Error{}function P(e,t){if(!e)throw new ee(`Unmanaged or modified Codex Skill: ${t}`)}async function Fe(e,t,r,n){let{dlopen:s,read:o}=await import("bun:ffi"),i=s("/usr/lib/libSystem.B.dylib",{__error:{args:[],returns:"ptr"},pathconf:{args:["ptr","i32"],returns:"i64"},openat:{args:["i32","ptr","i32","i32","i32","i32","i32","i32","i32"],returns:"i32"},mkdirat:{args:["i32","ptr","i32"],returns:"i32"},unlinkat:{args:["i32","ptr","i32"],returns:"i32"},renameatx_np:{args:["i32","ptr","i32","ptr","u32"],returns:"i32"}}),a=i.symbols,c=a.__error(),l=()=>o.i32(c),d=(p)=>Buffer.from(p+"\x00"),f=[],h,u=(p,g)=>{throw Error(`Cannot ${p} ${g} (errno ${l()})`)},m=()=>{for(let p of f){let g=N(p.fd);S(I(D(p.path),g),`Codex directory changed: ${p.path}`),S(!h.some((v)=>I(g,v)),`Codex Skill path overlaps protected directory: ${p.path}`)}},R=(p,g,v,b=0)=>{let w=a.openat(p.fd,d(g),v,b,0,0,0,0,b);if(w>=0)return w;if(l()===2)return;u("open",E.join(p.path,g))},y=(p,g,v=!1)=>{m();let b=E.join(p.path,g),w=R(p,g,ye);if(w===void 0&&v){if(a.mkdirat(p.fd,d(g),448)!==0&&l()!==17)u("create",b);w=R(p,g,ye),S(w!==void 0,`Codex directory disappeared: ${b}`)}if(w===void 0)return;let L={path:b,fd:w};if(!I(D(b),N(w)))throw O.closeSync(w),Error(`Codex directory changed: ${b}`);return L},F=(p,g)=>{if(m(),a.mkdirat(p.fd,d(g),448)!==0)u("create",E.join(p.path,g));let v=y(p,g);return S(v,`Codex directory disappeared: ${g}`),v},A=(p,g,v,b=!1,w=!1)=>{m();let L=E.join(p.path,g),M=D(L);if(S(I(D(p.path),N(p.fd))&&M&&I(M,v)&&(!w||M.ctimeNs===v.ctimeNs&&M.mtimeNs===v.mtimeNs&&M.mode===v.mode&&M.uid===v.uid&&M.nlink===v.nlink&&M.size===v.size),`Codex entry changed: ${L}`),a.unlinkat(p.fd,d(g),b?128:0)!==0)u("remove",L)},K=(p,g,v,b)=>{if(m(),S(I(D(p.path),N(p.fd))&&I(D(g.path),N(g.fd)),"Codex publication directory changed"),a.renameatx_np(p.fd,d(v),g.fd,d(v),b)!==0)u("publish or move Codex Skill",E.join(g.path,v))};try{let p=Ze(e,r,(b)=>{let w=a.pathconf(d(b),11);return S(w===0n||w===1n,`Cannot determine directory case sensitivity: ${b}`),w===1n});if(!p)return;h=p,f.push({path:"/",fd:O.openSync("/",ye)});for(let b of e.split("/").filter(Boolean)){let w=y(f[f.length-1],b,t);if(!w)return;f.push(w)}let g=f[f.length-1],v=y(g,"skills",t);if(!v)return;return f.push(v),m(),await n({codex:g,skills:v,check:m,at:R,openDirectory:y,mkdir:F,remove:A,move:K})}finally{for(let p of f.reverse())O.closeSync(p.fd);i.close()}}function me(e,t,r=0){try{let n=O.realpathSync(e);return{path:n,existing:n}}catch(n){if(n.code!=="ENOENT"&&n.code!=="ENOTDIR")throw n;if(n.code==="ENOENT"&&D(e)?.isSymbolicLink())return S(r<40,`Too many directory symlinks: ${e}`),me(E.resolve(E.dirname(e),O.readlinkSync(e)),t,r+1);let s=me(E.dirname(e),t,r),o=t(s.existing)?E.basename(e):E.basename(e).toLowerCase();return{path:E.join(s.path,o),existing:s.existing}}}function Ze(e,{paths:t,uninstall:r,log:n},s){let o=E.join(e,"skills",C),i=(y,F)=>F===y||F.startsWith(y+"/"),a=(y,F,A)=>i(y,F)||i(y,A)||i(A,y),c=(y)=>me(y,s).path,l=c(e),d=c(E.join(e,"skills")),f=D(o)?.isDirectory()?c(o):E.join(d,C),h=E.join(process.env.HOME||Oe.homedir(),".agents","skills"),u=[...t,h],m=u.map(c),R=u.findIndex((y,F)=>a(y,e,o)||a(m[F],l,f));if(R!==-1){let F=`Codex Skill path overlaps ${R===t.length?"the other Codex discovery root":"portable installation"}: ${o}`;if(r){n(`Keeping Codex Skill: ${F}`);return}throw Error(F)}return m.flatMap((y)=>{try{let F=D(y);return F?.isDirectory()?[F]:[]}catch(F){if(F.code!=="ENOTDIR")throw F;return[]}})}var J=".forge-skill-install.json",Ne="forge-kit/global-codex-skill",se=420,Ie=384,ge=process.getuid();function j(e,t){e.check();let r=B.join(t.path,C),n=D(r);if(!n)return;P(n.isDirectory()&&n.uid===BigInt(ge)&&(q(n)&3602)===0,r);let s=e.openDirectory(t,C);P(s,r);try{P(I(n,N(s.fd))&&k.readdirSync(r).sort().join("\x00")===[J,"SKILL.md"].join("\x00"),r);let o={};for(let[a,c]of[["SKILL.md",se],[J,Ie]]){let l=B.join(r,a),d=D(l);P(d&&d.isFile()&&d.nlink===1n&&d.uid===BigInt(ge)&&q(d)===c,r);let f=e.at(s,a,V);P(f!==void 0,r);try{let h=N(f);P(I(d,h),r);let u=k.readFileSync(f),m=N(f);P(I(m,D(l))&&m.nlink===1n&&m.uid===BigInt(ge)&&q(m)===c&&h.mtimeNs===m.mtimeNs&&h.ctimeNs===m.ctimeNs&&h.size===m.size,r),o[a]={node:m,bytes:u}}finally{k.closeSync(f)}}let i;try{i=JSON.parse(o[J].bytes.toString("utf8")),Q(o["SKILL.md"].bytes)}catch{throw new ee(`Invalid Codex Skill ownership record: ${r}`)}return P(i&&Object.keys(i).sort().join(",")==="format,mode,product,sha256,tag"&&i.format===1&&i.product===Ne&&typeof i.tag==="string"&&pe.test(i.tag)&&i.mode===se&&i.sha256===H(o["SKILL.md"].bytes),r),P(I(D(r),n)&&k.readdirSync(r).sort().join("\x00")===[J,"SKILL.md"].join("\x00"),r),{node:n,files:o,record:i}}finally{k.closeSync(s.fd)}}function te(e,t){return!!e&&!!t&&I(e.node,t.node)&&["SKILL.md",J].every((r)=>I(e.files[r].node,t.files[r].node)&&e.files[r].bytes.equals(t.files[r].bytes)&&e.files[r].node.mtimeNs===t.files[r].node.mtimeNs&&e.files[r].node.ctimeNs===t.files[r].node.ctimeNs)}function Ce(e,t,r){let n=j(e,t);S(te(n,r),`Detached Codex Skill changed: ${B.join(t.path,C)}`);let s=e.openDirectory(t,C);S(s,"Detached Codex Skill disappeared");try{S(I(N(s.fd),r.node),`Detached Codex Skill changed: ${s.path}`);for(let o of["SKILL.md",J])e.remove(s,o,r.files[o].node,!1,!0);e.remove(t,C,r.node,!0)}finally{k.closeSync(s.fd)}}function Ge(e,t,r,n,s,o){try{if(D(B.join(r.path,C))){let a=j(e,r);if(o&&te(a,o))Ce(e,r,o);else throw Error("Unexpected detached contents")}e.remove(t,n,s,!0)}catch(i){throw Error(`Codex Skill staging retained at ${r.path}: ${i.message}`)}finally{k.closeSync(r.fd)}}async function Qe(e,t,r,n,s,o){s();let{codex:i,skills:a}=e,c=B.join(a.path,C),l=t===void 0,d=".forge-skill-install-lock",f=e.mkdir(a,d),h=N(f.fd);try{await Bun.sleep(0),s();let u;try{u=j(e,a)}catch(K){if(l&&K instanceof ee){o(`Keeping ${c}: ${K.message}`);return}throw K}if(l&&!u)return;let m=l?void 0:{format:1,product:Ne,tag:r,sha256:H(t),mode:se};if(u&&m&&u.record.tag===r&&u.record.sha256===m.sha256&&!n)return"unchanged";let R=`.forge-skill-stage-${Ee.randomUUID()}`,y=e.mkdir(i,R),F=N(y.fd),A;try{if(!l){let p=e.mkdir(y,C),g=[];try{for(let[v,b,w]of[["SKILL.md",t,se],[J,JSON.stringify(m),Ie]]){let L=e.at(p,v,k.constants.O_WRONLY|k.constants.O_CREAT|k.constants.O_EXCL|k.constants.O_NOFOLLOW,w);S(L!==void 0,"Codex staging file disappeared");try{g.push([v,N(L)]),k.writeFileSync(L,b),k.fchmodSync(L,w)}finally{k.closeSync(L)}}A=j(e,y)}catch(v){for(let[b,w]of g.reverse())e.remove(p,b,w);throw e.remove(y,C,N(p.fd),!0),v}finally{k.closeSync(p.fd)}}await Bun.sleep(0),s();let K=j(e,a);if(S(u?te(u,K):!K,`Codex Skill changed: ${c}`),l)e.move(a,y,C,4);else e.move(y,a,C,u?2:4);if(u){try{S(te(j(e,y),u),"Detached Codex Skill changed")}catch(p){let g=j(e,a);throw S(l?!g:te(g,A),`Cannot restore changed Codex Skill; retained at ${B.join(y.path,C)}`),e.move(y,a,C,l?4:2),p}Ce(e,y,u)}if(l)o(`Removed managed Codex Skill at ${c}`);return await Bun.sleep(0),s(),u?"updated":"installed"}finally{Ge(e,i,y,R,F,A)}}finally{try{e.remove(a,d,h,!0)}finally{k.closeSync(f.fd)}}}async function Re(e,t,r,n={}){let{root:s=process.env.CODEX_HOME||B.join(process.env.HOME||De.homedir(),".codex"),force:o=!1,checkSignal:i=()=>{},log:a=()=>{}}=n,c;try{c=U(s),U(B.join(c,"skills"))}catch(l){if(t===void 0&&!l.code){a(`Keeping Codex Skill: ${l.message}`);return}throw l}if(t!==void 0)S(pe.test(r),"Invalid global Skill release tag"),Q(t);return Fe(c,t!==void 0,{paths:e,uninstall:t===void 0,log:a},(l)=>Qe(l,t,r,o,i,a))}async function Le(e=()=>{},t=()=>{}){let r=Bun.which("codex");S(r,"Codex executable not found on PATH"),e();let n,s,o;try{o=Bun.spawn([r,"--version"],{stdout:"pipe",stderr:"ignore"}),t(o),s=o.stdout.getReader();let i=async()=>{let f="",h=new TextDecoder;for(;;){let{done:u,value:m}=await s.read();if(u)return f+h.decode();f+=h.decode(m,{stream:!0}),S(f.length<=8192,"Codex --version returned excessive output")}},a=new Promise((f,h)=>{n=setTimeout(()=>{o?.kill("SIGKILL"),h(Error("Codex --version timed out"))},1e4)}),c=o.exited.then((f)=>(e(),f)),[l,d]=await Promise.race([Promise.all([i(),c]),a]);e(),S(d===0,`Codex --version failed (exit ${d})`),S(/^(?:(?:codex(?:-cli)?)\s+)?v?(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(l.trim()),"Codex --version returned no valid version")}finally{clearTimeout(n);try{if(o&&o.exitCode===null&&o.signalCode===null)o.kill("SIGKILL");if(s)await s.cancel().catch(()=>{});if(o)await o.exited}finally{t(void 0)}}}var oe=G(require("fs"),1),X=require("path");var _=require("bun:ffi");var ae=require("bun:ffi");function he(e){if(process.platform!=="darwin")throw Error("Darwin system calls are unavailable on this platform");return ae.dlopen("/usr/lib/libSystem.B.dylib",e).symbols}function Te(){let{__error:e}=he({__error:{returns:"ptr",args:[]}}),t=e();if(!t)throw Error("Cannot obtain filesystem error state");return()=>ae.read.i32(t)}var x=require("fs"),Se=require("os"),Y=require("path");function le(e,t){return e.dev===t.dev&&e.ino===t.ino&&e.size===t.size&&e.mtimeMs===t.mtimeMs}var ce=x.constants.O_RDONLY|x.constants.O_DIRECTORY|x.constants.O_NOFOLLOW;function Pe(){return{...he({openat:{args:["i32","ptr","i32","i32","i32","i32","i32","i32","i32"],returns:"i32"},mkdirat:{args:["i32","ptr","i32"],returns:"i32"},renameat:{args:["i32","ptr","i32","ptr"],returns:"i32"},unlinkat:{args:["i32","ptr","i32"],returns:"i32"}}),errno:Te()}}var de;function z(e){if(!e||e==="."||e===".."||e.includes("/")||e.includes("\x00"))throw Error("Invalid directory entry name");return Buffer.from(e+"\x00")}function re(e,t,r,n){let s=de??=Pe(),o=s.openat(e,_.ptr(t),r,n,0,0,0,0,n);if(o>=0)return o;if(s.errno()===Se.constants.errno.ENOENT)return;throw Error("Cannot open directory entry safely (unsupported identity or denied access)")}function ne(e,t){let r=x.lstatSync(e,{bigint:!0}),n=x.fstatSync(t,{bigint:!0});return r.isDirectory()&&n.isDirectory()&&r.dev===n.dev&&r.ino===n.ino}function Be(e,t,r,n=!0){let s=t.map(z);if(process.platform!=="darwin")throw Error("Descriptor-relative filesystem operations are unavailable on this platform");let o=de??=Pe(),i=Y.resolve(e),a=x.realpathSync.native(i),c=[{path:a,fd:x.openSync(a,ce)}],l=()=>{if(!ne(i,c[0].fd)||x.realpathSync.native(i)!==a||c.some(({path:d,fd:f})=>!ne(d,f)))throw Error("Directory changed while publishing a file")};try{for(let[f,h]of s.entries()){l();let u=c[c.length-1],m=re(u.fd,h,ce,0);if(m===void 0){if(!n)throw Error("Missing directory");if(o.mkdirat(u.fd,_.ptr(h),448)!==0&&o.errno()!==Se.constants.errno.EEXIST)throw Error("Cannot create directory safely");if(m=re(u.fd,h,ce,0),m===void 0)throw Error("Directory disappeared during creation")}c.push({path:Y.join(u.path,t[f]),fd:m})}let{fd:d}=c[c.length-1];return r({open(f,h,u=0){return l(),re(d,z(f),h|x.constants.O_NOFOLLOW,u)},rename(f,h){l();let u=z(f),m=z(h);if(o.renameat(d,_.ptr(u),d,_.ptr(m))!==0)throw Error("Cannot replace file atomically")},removeFile(f,h,u){l(),Ve(d,c[c.length-1].path,f,h,u)},removeTree(f,h,u){l(),_e(d,c[c.length-1].path,f,h,u)},remove(f){let h=z(f);o.unlinkat(d,_.ptr(h),0)}})}finally{for(let{fd:d}of c.reverse())x.closeSync(d)}}function Ve(e,t,r,n,s){let o=z(r),i=Y.join(t,r),a=de;if(!x.lstatSync(i).isFile())throw Error("Cleanup file changed");let c=re(e,o,x.constants.O_RDONLY|x.constants.O_NOFOLLOW|x.constants.O_NONBLOCK,0);if(c===void 0)throw Error("Missing cleanup file");try{let l=x.fstatSync(c),d=x.lstatSync(i);if(!l.isFile()||!d.isFile()||!le(l,n)||!le(d,n)||a.unlinkat(e,_.ptr(o),0)!==0)throw Error("Cannot remove cleanup file safely");s(l.size)}finally{x.closeSync(c)}}function _e(e,t,r,n,s){let o=z(r),i=Y.join(t,r),a=n.get(i);if(!a)throw Error("Unplanned directory");let c=re(e,o,ce,0);if(c===void 0)throw Error("Missing cleanup directory");let l=de;try{let d=x.fstatSync(c);if(!le(d,a)||!ne(i,c))throw Error("Cleanup directory changed");let f=x.readdirSync(i);if(!ne(i,c))throw Error("Cleanup directory moved");for(let u of f){let m=Y.join(i,u),R=n.get(m),y=x.lstatSync(m);if(!R||y.dev!==d.dev||!le(y,R))throw Error("Cleanup entry changed");if(y.isDirectory()){_e(c,i,u,n,s);continue}if(!y.isFile()&&!y.isSymbolicLink()||l.unlinkat(c,_.ptr(z(u)),0)!==0)throw Error("Cannot remove cleanup entry");if(y.isFile())s(y.size)}let h=128;if(!ne(i,c)||l.unlinkat(e,_.ptr(o),h)!==0)throw Error("Cannot remove cleanup directory")}finally{x.closeSync(c)}}function fe(e,t){return t&&I(e,t)&&t.isFile()&&t.nlink===1n&&e.mode===t.mode&&e.uid===t.uid&&e.size===t.size&&e.mtimeNs===t.mtimeNs&&e.ctimeNs===t.ctimeNs}function $e(e){let t=U(X.dirname(e)),r=X.basename(e),n=X.join(t,r);return Be("/",t.split("/").filter(Boolean),(s)=>{let o=D(n);S(o&&o.isFile()&&o.nlink===1n,`Invalid release file: ${n}`);let i=s.open(r,V);S(i!==void 0,`Missing release file: ${n}`);try{let a=N(i);S(fe(o,a),`Release file changed: ${n}`);let c=oe.readFileSync(i),l=N(i),d=s.open(r,V);S(d!==void 0,`Missing release file: ${n}`);try{S(fe(a,l)&&fe(l,N(d))&&fe(l,D(n)),`Release file changed: ${n}`)}finally{oe.closeSync(d)}return{bytes:c,mode:q(l)}}finally{oe.closeSync(i)}},!1)}})(exports, require, module, "", "");
return module.exports; })();
// END GENERATED GLOBAL SKILL
const { hash, directoryPath, validateSkillMetadata, globalSkill, probeCodex, readReleaseFile } = skillHelpers;

const [requested, prefixArg, binArg, localArchive, checksumArg, uninstallArg, skillChoice] = process.argv.slice(2);
const releasePattern = /^v\d+\.\d+\.\d+$/;
const marker = ".forge-install.json";
const skillAsset = "global-skills/forge-kit/SKILL.md";
const repo = "XuanLee-HEALER/forge-kit";
const cleanup = [];
const rollback = [];
let child;
let interrupted = "";
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    interrupted = signal;
    child?.kill();
  });
}

function requireThat(condition, message) {
  if (!condition) throw new Error(message);
}
function status(path) {
  return fs.lstatSync(path, { throwIfNoEntry: false });
}
function checkSignal() {
  requireThat(!interrupted, `Interrupted by ${interrupted}`);
}
function normalizeVersion(value) {
  const tag = value.startsWith("v") ? value : `v${value}`;
  requireThat(releasePattern.test(tag), `Invalid release version: ${value}`);
  return tag;
}
async function command(args, options = {}) {
  checkSignal();
  child = Bun.spawn(args, { stdout: "pipe", stderr: "inherit", ...options });
  const output = await new Response(child.stdout).text();
  const code = await child.exited;
  child = undefined;
  checkSignal();
  requireThat(code === 0, `${args[0]} failed (exit ${code})`);
  return output.trim();
}
// The default installation and Rex session registry share a dedicated private prefix.
function restrictPrivatePrefix(directory) {
  const visible = status(directory);
  const fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    const opened = fs.fstatSync(fd);
    requireThat(visible?.dev === opened.dev && visible.ino === opened.ino &&
      opened.isDirectory() && opened.uid === process.getuid() &&
      (opened.mode & 0o7722) === 0o700,
      "Unsafe Forge Kit data directory; inspect its ownership and permissions");
    if ((opened.mode & 0o7777) !== 0o700) fs.fchmodSync(fd, 0o700);
    const current = status(directory);
    requireThat(current?.dev === opened.dev && current.ino === opened.ino &&
      (current.mode & 0o7777) === 0o700, "Forge Kit data directory changed");
  } finally {
    fs.closeSync(fd);
  }
}
function lock(directory) {
  const path = join(directory, ".forge-install-lock");
  fs.mkdirSync(path, { mode: 0o700 });
  cleanup.push(() => fs.rmdirSync(path));
}
function temp(directory, name) {
  const path = fs.mkdtempSync(join(directory, name));
  cleanup.push(() => fs.rmSync(path, { recursive: true, force: true }));
  return path;
}

// Content fingerprints make reinstall/uninstall conditional on the complete owned tree.
function inventory(root, skipMarker = false) {
  requireThat(status(root)?.isDirectory(), `Invalid release directory: ${root}`);
  const result = Object.create(null);
  function visit(relative) {
    for (const name of fs.readdirSync(join(root, relative)).sort()) {
      if (skipMarker && !relative && name === marker) continue;
      const path = relative ? `${relative}/${name}` : name;
      const absolute = join(root, path);
      const node = status(absolute);
      requireThat(node.isDirectory() || (node.isFile() && node.nlink === 1), `Unexpected file type: ${absolute}`);
      result[path] = node.isDirectory() ? "directory" : `file:${node.mode & 0o777}:${hash(fs.readFileSync(absolute))}`;
      if (node.isDirectory()) visit(path);
    }
  }
  visit("");
  return result;
}
function equalInventory(a, b) {
  return Object.keys(a).length === Object.keys(b).length &&
    Object.keys(a).every(path => Object.hasOwn(b, path) && a[path] === b[path]);
}
function ownedRelease(path) {
  const recordPath = join(path, marker);
  requireThat(status(path)?.isDirectory() && status(recordPath)?.isFile(), `Unmanaged release: ${path}`);
  requireThat(status(recordPath).nlink === 1, `Unexpected installation record: ${recordPath}`);
  const record = JSON.parse(fs.readFileSync(recordPath, "utf8"));
  requireThat(record.format === 1 && record.tag === basename(path) &&
    /^[a-f0-9]{64}$/.test(record.sha256) && record.files &&
    equalInventory(inventory(path, true), record.files), `Release contents differ from installation record: ${path}`);
  return record;
}
function linkValue(path) {
  const node = status(path);
  requireThat(!node || node.isSymbolicLink(), `Unmanaged existing entry: ${path}`);
  return node ? fs.readlinkSync(path) : undefined;
}
function replaceLink(path, target, oldValue) {
  const staging = temp(dirname(path), ".forge-link-");
  const candidate = join(staging, "link");
  fs.symlinkSync(target, candidate);
  requireThat(linkValue(path) === oldValue, `Entry changed during installation: ${path}`);
  fs.renameSync(candidate, path);
  rollback.push(() => {
    if (linkValue(path) !== target) throw new Error(`Entry changed during rollback: ${path}`);
    if (oldValue === undefined) fs.unlinkSync(path);
    else {
      fs.symlinkSync(oldValue, candidate);
      fs.renameSync(candidate, path);
    }
  });
}

// Only POSIX ustar regular files and directories from the release allowlist are accepted.
function inspectTar(bytes, tag) {
  const root = `forge-kit-${tag}`;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const members = new Map();
  const field = (header, start, size) => {
    const data = header.subarray(start, start + size);
    const end = data.indexOf(0);
    if (end < 0) return decoder.decode(data);
    requireThat(data.subarray(end).every(byte => byte === 0), "Invalid tar field padding");
    return decoder.decode(data.subarray(0, end));
  };
  const number = (header, start, size) => {
    const value = decoder.decode(header.subarray(start, start + size)).replace(/[\0 ]+$/, "").trimStart();
    requireThat(/^[0-7]+$/.test(value), "Invalid tar number");
    const parsed = Number.parseInt(value, 8);
    requireThat(Number.isSafeInteger(parsed), "Tar number exceeds safe range");
    return parsed;
  };
  let offset = 0;
  while (offset + 512 <= bytes.length) {
    const header = bytes.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) break;
    requireThat(field(header, 257, 6) === "ustar" && field(header, 263, 2) === "00", "Expected POSIX ustar archive");
    const sum = header.reduce((total, byte, index) => total + (index >= 148 && index < 156 ? 32 : byte), 0);
    requireThat(sum === number(header, 148, 8), "Invalid tar header checksum");
    const type = header[156];
    const directory = type === 53;
    requireThat(directory || type === 48 || type === 0, "Unsupported tar member type");
    requireThat(!field(header, 157, 100), "Unexpected tar link target");
    const name = field(header, 0, 100);
    const parent = field(header, 345, 155);
    const fullPath = (parent ? `${parent}/${name}` : name).replace(directory ? /\/$/ : /$^/, "");
    requireThat(fullPath.split("/").every(part => part && part !== "." && part !== "..") &&
      !/[\\\u0000-\u001f\u007f]/.test(fullPath) &&
      (fullPath === root || fullPath.startsWith(root + "/")), `Invalid archive path: ${fullPath}`);
    const path = fullPath === root ? "" : fullPath.slice(root.length + 1);
    requireThat(!path.split("/").some(part => ["src", "tests", "node_modules", ".git", ".workbench"].includes(part)),
      `Forbidden archive member: ${path}`);
    const exactFiles = ["bin/forge", "kit.toml", "LICENSE", "README.md", "README.zh-CN.md", "dist/cli.js", "dist/ui-server.js", skillAsset];
    const exactDirectories = ["", "bin", "dist", "global-skills", "global-skills/forge-kit"];
    const subtree = /^(core|templates|dist\/ui|dist\/docs)(\/|$)/.test(path);
    requireThat(subtree || (directory ? exactDirectories.includes(path) : exactFiles.includes(path)), `Unexpected archive path: ${path}`);
    requireThat(!members.has(path), `Duplicate archive member: ${path}`);
    const size = number(header, 124, 12);
    const mode = number(header, 100, 8);
    requireThat((mode & ~0o777) === 0 && (!directory || size === 0), `Invalid archive member metadata: ${path}`);
    requireThat(offset + 512 + size <= bytes.length, "Truncated tar member");
    members.set(path, directory ? "directory" : `file:${mode}:${hash(bytes.subarray(offset + 512, offset + 512 + size))}`);
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  requireThat(bytes.length - offset >= 1024 && bytes.length % 512 === 0 &&
    bytes.subarray(offset).every(byte => byte === 0), "Invalid tar end marker");
  requireThat(members.get("") === "directory", "Archive is missing its version root");
  members.delete("");
  for (const path of members.keys()) {
    if (path.includes("/")) requireThat(members.get(path.slice(0, path.lastIndexOf("/"))) === "directory", `Missing archive parent: ${path}`);
  }
  return Object.fromEntries(members);
}

function requiresSkill(tag) {
  const [major, minor, patch] = tag.slice(1).split(".").map(BigInt);
  return major > 0n || minor > 13n || (minor === 13n && patch >= 17n);
}

function validateRelease(root, tag) {
  function file(path) {
    const absolute = join(root, path);
    requireThat(status(absolute)?.isFile() && status(absolute).size > 0, `Missing release file: ${path}`);
    return absolute;
  }
  if (requiresSkill(tag) || status(join(root, skillAsset))) {
    validateSkillMetadata(fs.readFileSync(file(skillAsset)));
  }
  const kit = Bun.TOML.parse(fs.readFileSync(file("kit.toml"), "utf8"));
  requireThat(kit.kit?.name === "forge-kit" && kit.kit.version === tag.slice(1), "Release manifest version mismatch");
  requireThat((status(file("bin/forge")).mode & 0o111) !== 0, "Forge entry is not executable");
  for (const path of ["LICENSE", "README.md", "README.zh-CN.md", "dist/cli.js",
    "dist/ui-server.js", "dist/ui/index.html", "dist/ui/app.js", "dist/ui/app.css",
    "dist/docs/index.html", "core/AGENTS.md", "templates/AGENTS.local.md",
    "templates/environments.example.json", "templates/models.toml", "templates/one-off-scripts-README.md",
    "templates/ship-policy.yaml", "templates/workbench.yaml"]) file(path);
  for (const path of [...kit.managed.rendered_files, ...kit.managed.copied_files,
    ...kit.managed.agent_files.map(name => `.codex/agents/${name}`)]) {
    requireThat(typeof path === "string" && path.split("/").every(part => part && part !== "." && part !== "..") &&
      !path.includes("\\"), "Invalid managed manifest path");
    file(`core/${path}`);
  }
  // Mirror CORE_SKILLS in src/assets/skills.ts for the standalone installer.
  for (const id of ["ready", "apply", "grill", "feature", "bugfix", "subtask",
    "triage", "review", "verify", "pr-triage", "ship"]) {
    file(`core/.agents/skills/${id}/SKILL.md`);
  }
  const manifest = JSON.parse(fs.readFileSync(file("dist/docs/.docs-output.json"), "utf8"));
  const actual = inventory(join(root, "dist/docs"));
  delete actual[".docs-output.json"];
  requireThat(manifest.version === 1 && Array.isArray(manifest.entries) &&
    Object.keys(actual).length === manifest.entries.length, "Invalid Book manifest");
  const declared = new Set();
  for (const entry of manifest.entries) {
    requireThat(!declared.has(entry.path) && Object.hasOwn(actual, entry.path) &&
      (entry.type === "directory" ? actual[entry.path] === "directory" :
        entry.type === "file" && actual[entry.path].startsWith("file:")), "Book manifest does not match contents");
    declared.add(entry.path);
  }
}

async function probe(entry, tag) {
  const reported = await command([entry, "--version"]);
  requireThat(reported === tag.slice(1), `Forge version mismatch: expected ${tag.slice(1)}, got ${reported}`);
}

// A separate control terminal keeps curl | bash and automated installs independent of stdin.
async function wantsSkill() {
  if (skillChoice === "--install-codex-skill") return true;
  if (skillChoice === "--skip-codex-skill") return false;
  const ci = ["CI", "CONTINUOUS_INTEGRATION", "GITHUB_ACTIONS", "BUILD_NUMBER", "TF_BUILD",
    "RUN_ID", "GITLAB_CI", "JENKINS_URL", "BUILDKITE", "CIRCLECI", "TRAVIS"];
  if (!ci.some(name => process.env[name])) {
    let fd;
    let terminal;
    try {
      // Nonblocking reads yield to the installer's signal handlers while waiting for input.
      fd = fs.openSync("/dev/tty", fs.constants.O_RDWR | fs.constants.O_NOCTTY | fs.constants.O_NONBLOCK);
      const { dlopen } = await import("bun:ffi");
      terminal = dlopen("/usr/lib/libSystem.B.dylib", {
        isatty: { args: ["i32"], returns: "i32" },
        tcgetpgrp: { args: ["i32"], returns: "i32" },
        getpgrp: { args: [], returns: "i32" },
      });
      const { isatty, tcgetpgrp, getpgrp } = terminal.symbols;
      if (isatty(fd) && tcgetpgrp(fd) === getpgrp()) {
        checkSignal();
        fs.writeSync(fd, "Install the global Codex $forge-kit Skill? [y/N] ");
        let answer = "";
        const byte = Buffer.alloc(1);
        while (tcgetpgrp(fd) === getpgrp()) {
          checkSignal();
          try {
            if (fs.readSync(fd, byte, 0, 1, null) !== 1) break;
          } catch (error) {
            if (error.code !== "EAGAIN" && error.code !== "EWOULDBLOCK") throw error;
            await Bun.sleep(50);
            continue;
          }
          if (byte[0] === 10) return /^y(es)?$/i.test(answer.trim());
          answer += String.fromCharCode(byte[0]);
        }
      }
    } catch {
      checkSignal();
      // An unavailable or unreadable terminal is a safe skip.
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
      terminal?.close();
    }
  }
  checkSignal();
  console.log("Skipping optional Codex Skill. Use --install-codex-skill to install it explicitly.");
  return false;
}

async function optionalSkill(target, tag, members, paths) {
  if (skillChoice === "--skip-codex-skill") return;
  try {
    if (!members[skillAsset]) {
      requireThat(skillChoice !== "--install-codex-skill", `Release ${tag} has no global Codex Skill asset`);
      console.log(`Release ${tag} has no global Codex Skill asset; skipping.`);
      return;
    }
    if (!await wantsSkill()) return;
    await probeCodex(checkSignal, value => { child = value; });
    const path = join(target, skillAsset);
    const { bytes, mode } = readReleaseFile(path);
    requireThat(members[skillAsset] === `file:${mode}:${hash(bytes)}`, "Verified Codex Skill asset changed");
    validateSkillMetadata(bytes);
    await globalSkill(paths, bytes, tag, { checkSignal, log: console.log });
    console.log(`Installed Codex Skill at ${join(directoryPath(process.env.CODEX_HOME || join(process.env.HOME, ".codex")), "skills", "forge-kit", "SKILL.md")}. Invoke $forge-kit in Codex.`);
  } catch (error) {
    throw new Error(`Portable installation completed; Codex Skill installation failed: ${error.message}. Retry with --install-codex-skill`);
  }
}

async function main() {
  const bunVersion = Bun.version.split(".").map(Number);
  requireThat(bunVersion[0] > 1 || (bunVersion[0] === 1 &&
    (bunVersion[1] > 4 || (bunVersion[1] === 4 && bunVersion[2] >= 4))),
    "Bun >= 1.4.4 is required. See https://bun.sh/docs/installation.");
  const prefix = directoryPath(prefixArg);
  const dataPrefix = join(process.env.XDG_DATA_HOME || join(process.env.HOME, ".local", "share"), "forge-kit");
  const privatePrefix = resolve(prefixArg) === resolve(dataPrefix);
  const binDir = directoryPath(binArg);
  const releases = directoryPath(join(prefix, "releases"));
  const current = join(prefix, "current");
  const entry = join(binDir, "forge");
  const expectedEntry = join(current, "bin/forge");
  requireThat(binDir !== releases && !binDir.startsWith(releases + "/") &&
    binDir !== current && !binDir.startsWith(current + "/"), "Bin directory overlaps the managed releases");
  const uninstall = uninstallArg === "true";
  requireThat(!uninstall || (!localArchive && !checksumArg), "--uninstall cannot be combined with archive options");
  const oldCurrent = linkValue(current);
  const oldEntry = linkValue(entry);
  if (oldCurrent !== undefined) {
    requireThat(/^releases\/v\d+\.\d+\.\d+$/.test(oldCurrent), `Unmanaged current link: ${current}`);
    ownedRelease(join(prefix, oldCurrent));
  }
  requireThat(oldEntry === undefined || (oldEntry === expectedEntry && oldCurrent !== undefined), `Unmanaged forge entry: ${entry}`);

  if (!uninstall) {
    fs.mkdirSync(prefix, { recursive: true, ...(privatePrefix && { mode: 0o700 }) });
    if (privatePrefix) restrictPrivatePrefix(prefix);
    fs.mkdirSync(binDir, { recursive: true });
  }
  for (const directory of new Set([prefix, binDir])) if (status(directory)) lock(directory);
  requireThat(linkValue(current) === oldCurrent && linkValue(entry) === oldEntry, "Installation links changed");

  if (uninstall) {
    const managed = [];
    if (status(releases)) {
      for (const name of fs.readdirSync(releases)) {
        const path = join(releases, name);
        if (releasePattern.test(name) && status(path)?.isDirectory() && status(join(path, marker))) {
          ownedRelease(path);
          managed.push(path);
        }
      }
    }
    if (oldEntry !== undefined) fs.unlinkSync(entry);
    if (oldCurrent !== undefined) fs.unlinkSync(current);
    for (const path of managed) fs.rmSync(path, { recursive: true });
    console.log("Forge Kit uninstalled.");
    if (skillChoice !== "--skip-codex-skill") {
      await globalSkill([releases, current, entry], undefined, "", { checkSignal, log: console.log });
    }
    return;
  }

  let tag = requested ? normalizeVersion(requested) : "";
  const work = temp(tmpdir(), "forge-download-");
  const input = join(work, "archive.tar.gz");
  const checksum = join(work, "checksum");
  let asset;
  if (localArchive) {
    const match = /^forge-kit-(v\d+\.\d+\.\d+)-darwin\.tar\.gz$/.exec(basename(localArchive));
    requireThat(match && (!tag || tag === match[1]), "Archive filename does not match the requested release version");
    tag = match[1];
    asset = basename(localArchive);
    fs.copyFileSync(localArchive, input);
    fs.copyFileSync(checksumArg || localArchive + ".sha256", checksum);
  } else {
    if (!tag) {
      const latest = JSON.parse(await command(["curl", "-fsSL", `https://api.github.com/repos/${repo}/releases/latest`]));
      requireThat(typeof latest.tag_name === "string" && releasePattern.test(latest.tag_name), "Invalid latest release tag");
      tag = latest.tag_name;
    }
    asset = `forge-kit-${tag}-darwin.tar.gz`;
    const url = `https://github.com/${repo}/releases/download/${tag}/${asset}`;
    await command(["curl", "-fsSL", "-o", input, url]);
    if (checksumArg) fs.copyFileSync(checksumArg, checksum);
    else await command(["curl", "-fsSL", "-o", checksum, url + ".sha256"]);
  }
  const line = fs.readFileSync(checksum, "utf8").trim();
  const match = /^([a-fA-F0-9]{64})(?:[ \t]+\*?([^\r\n]+))?$/.exec(line);
  requireThat(match && (!match[2] || match[2] === asset), "Invalid or ambiguous SHA-256 checksum");
  const digest = (await command(["shasum", "-a", "256", input])).split(/\s+/)[0];
  requireThat(digest === match[1].toLowerCase(), "SHA-256 checksum mismatch");

  const tar = Bun.gunzipSync(fs.readFileSync(input));
  const members = inspectTar(tar, tag);
  fs.mkdirSync(releases, { recursive: true });
  const target = join(releases, tag);
  const existing = status(target) ? ownedRelease(target) : undefined;
  requireThat(!existing || (existing.sha256 === digest && equalInventory(existing.files, members)),
    `Installed version conflicts with archive: ${target}`);
  const staged = temp(prefix, ".forge-stage-");
  const extracted = join(staged, `forge-kit-${tag}`);
  const verifiedTar = join(work, "archive.tar");
  fs.writeFileSync(verifiedTar, tar);
  await command(["tar", "-xf", verifiedTar, "-C", staged,
    "--no-xattrs", "--no-acls", "--no-mac-metadata", "--no-same-owner", "-p"]);
  requireThat(equalInventory(inventory(extracted), members), "Extracted release differs from verified archive");
  validateRelease(extracted, tag);
  await probe(join(extracted, "bin/forge"), tag);

  if (!existing) {
    fs.writeFileSync(join(extracted, marker), JSON.stringify({ format: 1, tag, sha256: digest, files: members }), { flag: "wx", mode: 0o600 });
    requireThat(!status(target), `Release directory already exists: ${target}`);
    fs.renameSync(extracted, target);
    rollback.push(() => {
      ownedRelease(target);
      fs.rmSync(target, { recursive: true });
    });
  }
  replaceLink(current, `releases/${tag}`, oldCurrent);
  replaceLink(entry, expectedEntry, oldEntry);
  await probe(entry, tag);
  rollback.length = 0;
  console.log(`Installed Forge Kit ${tag} at ${target}`);
  console.log(`Ensure ${binDir} is on your PATH. Forge entry: ${entry}`);
  await optionalSkill(target, tag, members, [releases, current, entry]);
}

try {
  await main();
} catch (error) {
  console.error(`Install failed: ${error.message}`);
  process.exitCode = 1;
  for (const action of rollback.reverse()) {
    try { action(); } catch (failure) { console.error(`Rollback failed: ${failure.message}`); }
  }
} finally {
  for (const action of cleanup.reverse()) {
    try { action(); } catch (failure) { console.error(`Cleanup failed: ${failure.message}`); process.exitCode = 1; }
  }
}
TS
