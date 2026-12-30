import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import vm from "node:vm";

test("Google widget target is absent through first hydration and initialized only after mounting",async()=>{
    const src=ts.transpileModule(readFileSync("src/components/PreferredSourceButton.tsx","utf8"),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020,jsx:ts.JsxEmit.ReactJSX}}).outputText;
    const exports={}; let mounted=false,init=0;
    let effects=[];
    const jsx=(type,props)=>({type,props});
    const mocks={react:{useState:()=>[mounted,value=>{mounted=value;}],useEffect:fn=>effects.push(fn)},"react/jsx-runtime":{jsx,jsxs:jsx}};
    vm.runInNewContext(src,{exports,require:name=>mocks[name],window:{PREFERRED_SOURCE:{ready:async()=>({init(){init++}})}}});
    const pre=exports.PreferredSourceButton({className:"mb-5"});
    assert.equal(pre.props.children,false);
    assert.equal(init,0);
    effects[0]();effects[1]();effects=[];
    const post=exports.PreferredSourceButton({className:"mb-5"});
    assert.equal(post.props.children.props["google-add-preferred-source-btn"],"");
    effects[1]();await Promise.resolve();assert.equal(init,1);
});
