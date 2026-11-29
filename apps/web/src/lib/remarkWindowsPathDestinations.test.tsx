import ReactMarkdown from "react-markdown";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { remarkWindowsPathDestinations } from "./remarkWindowsPathDestinations";

function render(markdown: string): string {
  return renderToStaticMarkup(
    <ReactMarkdown remarkPlugins={[remarkWindowsPathDestinations]} urlTransform={(url) => url}>
      {markdown}
    </ReactMarkdown>,
  );
}

describe("remarkWindowsPathDestinations", () => {
  it("keeps backslashes before dot-directories in Windows image and link paths", () => {
    const markup = render(
      "![proof](C:\\Users\\me\\.synara\\generated_images\\proof.png)\n\n" +
        "[log](C:\\Users\\me\\.codex\\run.log)",
    );

    expect(markup).toContain('src="C:%5CUsers%5Cme%5C.synara%5Cgenerated_images%5Cproof.png"');
    expect(markup).toContain('href="C:%5CUsers%5Cme%5C.codex%5Crun.log"');
  });

  it("handles angle-bracket destinations with spaces and titles", () => {
    expect(render('![p](<C:\\My Files\\.cache\\p.png> "Proof")')).toContain(
      'src="C:%5CMy%20Files%5C.cache%5Cp.png" alt="p" title="Proof"',
    );
  });

  it("leaves author-escaped Windows paths and non-Windows escapes to CommonMark", () => {
    expect(render("![p](C:\\\\Users\\\\me\\\\.synara\\\\p.png)")).toContain(
      'src="C:%5CUsers%5Cme%5C.synara%5Cp.png"',
    );
    expect(render("![x](C:\\work\\.synara\\report\\(final\\).png)")).toContain(
      'src="C:%5Cwork%5C.synara%5Creport(final).png"',
    );
    expect(render("![p](https://example.com/a\\_b.png)")).toContain(
      'src="https://example.com/a_b.png"',
    );
  });
});
