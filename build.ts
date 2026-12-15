const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const isJointE2E = process.env.AC_JOINT_E2E === '1';
if (!isJointE2E) {
    require('dotenv').config();
}

function getManifestNameForBranch({ name, currentBranch, isBranchedFromBeta }) {
    const betaSuffix = ' - Release Candidate';
    if (currentBranch === 'beta' || isBranchedFromBeta) {
        return name.includes(betaSuffix) ? name : `${name}${betaSuffix}`;
    }
    return name.includes(betaSuffix) ? name.replace(betaSuffix, '') : name;
}

function updateManifestNameForBranch({ manifestPath, currentBranch, isBranchedFromBeta }) {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const currentName = manifest.name;
    const nextName = getManifestNameForBranch({
        name: currentName,
        currentBranch,
        isBranchedFromBeta,
    });
    if (nextName !== currentName) {
        manifest.name = nextName;
        fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
        if (nextName.includes(' - Release Candidate')) {
            console.log(`Updated manifest name for beta branch: ${manifest.name}`);
        } else {
            console.log(`Updated manifest name for ${currentBranch} branch: ${manifest.name}`);
        }
    }
    return manifest;
}

async function runBuild() {
    const { build } = require('esbuild');
    const copyStaticFiles = require('esbuild-copy-static-files');
    const svgr = require('esbuild-plugin-svgr');
    const { sassPlugin } = require('esbuild-sass-plugin');

    await fs.promises.rm('./dist', { recursive: true, force: true });

    try {
        // find styled-components issue and fix it
        let dependencyFile = fs.readFileSync('./node_modules/styled-components/dist/styled-components.browser.esm.js', 'utf8');
        dependencyFile = dependencyFile.replaceAll('process.env.', 'process.env?.');
        fs.writeFileSync('./node_modules/styled-components/dist/styled-components.browser.esm.js', dependencyFile);
    } catch (e) { console.log(e) }

    // Joint tests use the public assets and manifest from the selected revision.
    if (!isJointE2E) {
        await fs.promises.rm('./public/embeddable/index.html', { recursive: true, force: true });
        try {
            const currentBranch = execSync('git branch --show-current', { encoding: 'utf8' }).trim();
            const manifestPath = './public/manifest.json';

            let isBranchedFromBeta = false;
            try {
                execSync('git merge-base --is-ancestor beta HEAD', { encoding: 'utf8' });
                isBranchedFromBeta = true;
            } catch {
                // beta is not an ancestor of current branch
            }

            updateManifestNameForBranch({ manifestPath, currentBranch, isBranchedFromBeta });
        } catch (e) {
            console.log('Error updating manifest for branch:', e.message);
        }
    }

    await build({
        entryPoints: ['src/content.ts', 'src/popup.ts', 'src/sw.ts', 'src/root.tsx'],
        loader: { '.js': 'jsx', '.ts': 'ts', '.tsx': 'tsx', '.png': 'dataurl' },
        bundle: true,
        jsx: 'automatic',
        write: true,
        outdir: 'dist',
        sourcemap: isJointE2E && process.env.AC_JOINT_DEBUG === '1',
        define: {
            'process.env.MIXPANEL_TOKEN': JSON.stringify(isJointE2E ? '' : process.env.MIXPANEL_TOKEN ?? ''),
            'process.env.MIXPANEL_RAW_IDS_ENABLED': JSON.stringify(isJointE2E ? 'true' : process.env.MIXPANEL_RAW_IDS_ENABLED ?? 'true'),
            'process.env.RC_CLIENT_ID': JSON.stringify(isJointE2E ? '' : process.env.RC_CLIENT_ID ?? '')
        },
        plugins: [
            sassPlugin({
                loadPaths: [path.join(__dirname, 'src/lib')],
                silenceDeprecations: ['import'],
            }),
            copyStaticFiles({
                src: './public',
                dest: './dist',
                dereference: true,
                recursive: true,
            }),
            svgr()
        ]
    })

    // print out build datetime in local
    console.log(`Build datetime: ${new Date().toLocaleString()}`);
}

if (require.main === module) {
    runBuild();
}

module.exports = {
    getManifestNameForBranch,
    updateManifestNameForBranch,
    runBuild,
};
