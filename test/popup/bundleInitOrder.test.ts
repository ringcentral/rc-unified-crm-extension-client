import { execFileSync } from 'node:child_process';

// The source modules import each other in cycles. In the built popup.js a
// top-level alias of another module's default export (`const a = b;`) stays
// undefined forever when that module happens to be bundled later, which unit
// tests on the source modules cannot see.
test('popup bundle never copies a default export before it is assigned', () => {
    // Run the CLI in its own process: esbuild cannot run inside jsdom.
    const bundle = execFileSync(process.execPath, [
        'node_modules/esbuild/bin/esbuild', 'src/popup.ts', '--bundle', '--jsx=automatic', '--log-level=error',
        '--loader:.svg=text', '--loader:.scss=empty', '--loader:.css=empty', '--loader:.png=empty',
    ], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    const lines = bundle.split('\n');

    const assignedAt = new Map<string, number>();
    lines.forEach((line, index) => {
        const name = /^ {2}var (\w+_default\d*) = /.exec(line)?.[1];
        if (name) assignedAt.set(name, index);
    });
    const early = lines.flatMap((line, index) => {
        const source = /^ {2}var \w+ = (\w+_default\d*);$/.exec(line)?.[1];
        return source && (assignedAt.get(source) ?? -1) > index ? [line.trim()] : [];
    });

    expect(assignedAt.size).toBeGreaterThan(0);
    expect(early).toEqual([]);
}, 60_000);
