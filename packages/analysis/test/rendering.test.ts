import fs from 'fs';
import { renderSummaryText, summarizeFile } from '../src/index.js';
import { fixture } from './helpers.js';

// versions change with every release: keep them out of the snapshots
const withoutVersions = (text: string): string =>
  text.replace(/\(@cashscript\/analysis [^,]+, cashc [^)]+\)/g, '(@cashscript/analysis VERSION, cashc VERSION)');

describe('rendering', () => {
  it.each(['observations/escrow-shared.cash', 'shapes/cursor.cash', 'shapes/data-loop.cash', 'shapes/branch-index.cash'])(
    'renders %s as text',
    (name) => {
      expect(withoutVersions(renderSummaryText(summarizeFile(fixture(name))))).toMatchSnapshot();
    },
  );

  it('renders JSON with a schema version and provenance', () => {
    const summary = summarizeFile(fixture('observations/role-bare.cash'));
    const json = JSON.parse(JSON.stringify(summary));
    expect(json.schemaVersion).toEqual(2);
    // the source hash depends on line endings, which differ between checkouts
    expect(json).toMatchSnapshot({
      provenance: {
        toolVersion: expect.any(String),
        cashcVersion: expect.any(String),
        sources: [{ file: 'role-bare.cash', sha256: expect.stringMatching(/^[0-9a-f]{64}$/) }],
      },
    });
  });

  it('shows the README sample output as the tool prints it', () => {
    const readme = fs.readFileSync(new URL('../README.md', import.meta.url), 'utf8');
    const sample = /<!-- sample-output: (\S+) -->\n```text\n([\s\S]*?)```/.exec(readme);
    expect(sample).not.toBeNull();
    expect(sample![2]).toEqual(withoutVersions(renderSummaryText(summarizeFile(fixture(sample![1])))));
  });
});
