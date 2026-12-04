// Static module reachability. Shared imports are candidates for tracing, not invocation counts.
import { readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import ts from 'typescript';

const root = resolve('src');
const files = ts.sys.readDirectory(root, ['.ts','.tsx']).filter(path=>!path.includes('.test.'));
const modules = new Map();
for (const file of files) {
    const path = resolve(file);
    const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    const entry = { imports: [], tables: new Set(), rpcs: new Set(), http: false, storage: false };
    function visit(node) {
        if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly && ts.isStringLiteral(node.moduleSpecifier)) {
            const name = node.moduleSpecifier.text;
            if (name.startsWith('@/')) entry.imports.push(resolve(root,name.slice(2)));
            else if (name.startsWith('.')) entry.imports.push(resolve(dirname(path),name));
        }
        if (ts.isCallExpression(node)) {
            const callee = node.expression;
            if (ts.isIdentifier(callee) && callee.text === 'fetch') entry.http = true;
            if (ts.isPropertyAccessExpression(callee) && node.arguments[0] && ts.isStringLiteral(node.arguments[0])) {
                if (callee.name.text === 'rpc') entry.rpcs.add(node.arguments[0].text);
                if (callee.name.text === 'from' && ts.isPropertyAccessExpression(callee.expression) &&
                    callee.expression.name.text === 'storage') entry.storage = true;
                else if (callee.name.text === 'from' && !['Buffer','Array'].includes(callee.expression.getText(source))) {
                    entry.tables.add(node.arguments[0].text);
                }
            }
        }
        ts.forEachChild(node,visit);
    }
    visit(source);
    modules.set(path,entry);
}
for (const route of [...modules.keys()].filter(path=>/[\\/]app[\\/]api[\\/].*[\\/]route\.ts$/.test(path)).sort()) {
    const seen = new Set();
    function collect(path) {
        if (seen.has(path)) return;
        seen.add(path);
        for (const base of modules.get(path).imports) {
            const child = [base+'.ts',base+'.tsx',resolve(base,'index.ts')].find(f=>modules.has(f));
            if (child) collect(child);
        }
    }
    collect(route);
    const reachable = [...seen].map(path=>modules.get(path));
    const names = key=>[...new Set(reachable.flatMap(entry=>[...entry[key]]))].sort();
    console.log(JSON.stringify({ route: relative(root,route).replaceAll('\\','/'),
        tables:names('tables'),rpcs:names('rpcs'),http:reachable.some(m=>m.http),storage:reachable.some(m=>m.storage) }));
}
