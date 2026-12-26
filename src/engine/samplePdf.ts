interface SampleSection {
  title: string;
  paragraph: string;
  equation: string;
  caption: string;
}

const sections: readonly SampleSection[] = [
  {
    title: 'A Model for Active Reading',
    paragraph: 'Technical reading alternates between close inspection and wider synthesis. A page provides a stable source while annotations record open questions, intermediate reasoning, and evidence linked to the source.',
    equation: 'R(t) = S(t) + A(t)',
    caption: 'Reading state combines the visible source with its attached annotations.',
  },
  {
    title: 'Page Coordinates',
    paragraph: 'Each observation carries a document identifier, a page number, and a position in local page coordinates. Retaining local coordinates allows references to survive zooming and changes in window size.',
    equation: 'x_screen = z * x_page + t_x',
    caption: 'Zoom and translation map a page coordinate to the viewport.',
  },
  {
    title: 'Viewport and Scale',
    paragraph: 'Page contents vary in density. Large diagrams benefit from increased scale, while a wide view makes section boundaries easier to locate. The current scale affects presentation and leaves the source coordinates stable.',
    equation: 'visible_area = viewport_area / z^2',
    caption: 'The visible source area decreases quadratically with scale.',
  },
  {
    title: 'Notes in the Margins',
    paragraph: 'Margin space supports annotations near relevant text. Notes may extend outside the printed page boundary and remain attached to its vertical coordinate as the reader moves through the document.',
    equation: 'text_width = page_width - 2 * margin',
    caption: 'The printed text occupies a narrower measure than the page.',
  },
  {
    title: 'A Local Reference Frame',
    paragraph: 'A shared reference frame lets strokes, text notes, and clipped figures appear together. Regions are described by their origin and extent, enabling the same source interval to be inspected at different scales.',
    equation: 'area = (x_max - x_min) * (y_max - y_min)',
    caption: 'A rectangular region takes its area from its coordinate bounds.',
  },
  {
    title: 'Grouping Observations',
    paragraph: 'Nearby marks often describe the same item. The connection between two observations can propagate through neighboring marks, preserving a group even when its endpoints are far apart.',
    equation: 'connected(i, j) if distance(i, j) <= delta',
    caption: 'The distance threshold determines which observations initially connect.',
  },
  {
    title: 'Sampling a Stroke',
    paragraph: 'A pen path contains samples of position, pressure, and time. A renderer uses the sample trajectory to draw the centerline and the pressure samples to estimate how much ink appears along it.',
    equation: 'p_adjusted = clamp(p, 0, 1)^gamma',
    caption: 'A power curve maps normalized pressure to a renderer input.',
  },
  {
    title: 'Capturing an Excerpt',
    paragraph: 'An excerpt can retain both the pixels of a selected region and the coordinates needed to locate its source. That record helps a reader compare an excerpt with equations and captions elsewhere in the paper.',
    equation: 'clip = (document, page, x, y, width, height)',
    caption: 'An excerpt includes the source page and the dimensions of its region.',
  },
  {
    title: 'Bounding a Selection',
    paragraph: 'An axis-aligned bounding box gives a quick way to identify candidate marks for a selected region. A second geometric check can then determine whether the mark itself crosses the selection boundary.',
    equation: 'B = [min(x), max(x)] x [min(y), max(y)]',
    caption: 'The extremal coordinates give the smallest axis-aligned enclosure.',
  },
  {
    title: 'Moving Across a Document',
    paragraph: 'Distant cross-references make a long document easier to navigate. A page number acts as a stable destination, and readers can return to a previous page to compare intermediate conclusions.',
    equation: 'relative_position = (page - 1) / max(1, count - 1)',
    caption: 'Relative position ranges from the beginning to the end of the document.',
  },
  {
    title: 'Keeping a Reading Record',
    paragraph: 'A reading record should capture enough context to revisit an earlier inference. Notes can include a source reference, a brief paraphrase, and the next question raised by the passage.',
    equation: 'record = source + observation + question',
    caption: 'The source and its interpretation remain available for later comparison.',
  },
  {
    title: 'From Evidence to Synthesis',
    paragraph: 'The synthesis stage combines observations from several pages, tests them against competing explanations, and identifies gaps in the argument. Each claim can point back to the excerpt where the evidence appears.',
    equation: 'score(H) = sum_i weight(i) * evidence(i, H)',
    caption: 'A hypothesis score combines contributions from its supporting observations.',
  },
];

const ink = '0.10 0.15 0.23';
const muted = '0.31 0.38 0.46';
const blue = '0.12 0.31 0.52';
const border = '0.78 0.83 0.88';

function text(value: string, x: number, y: number, font: string, size: number, color = ink): string {
  const escaped = value.replace(/[\\()]/g, '\\$&');
  return `BT /${font} ${size} Tf ${color} rg ${x} ${y} Td (${escaped}) Tj ET`;
}

function paragraph(value: string, x: number, y: number): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of value.split(' ')) {
    if (line.length + word.length + 1 > 86) {
      lines.push(line);
      line = word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  }
  if (line) lines.push(line);
  return lines.map((row, index) => text(row, x, y - 17 * index, 'F3', 12));
}

function figure(page: number): string[] {
  const baseline = 330;
  const values = [20, 33, 41, 52, 61, 75].map((value, index) =>
    value + ((page * (index + 2)) % 13) - 6,
  );
  const points = values.map((value, index) => `${124 + index * 75} ${baseline + value}`);

  return [
    `${border} RG 0.8 w 54 299 504 156 re S`,
    text('ILLUSTRATIVE SERIES', 72, 434, 'F2', 9, blue),
    `${border} RG 104 ${baseline + 25} m 523 ${baseline + 25} l S`,
    `${border} RG 104 ${baseline + 50} m 523 ${baseline + 50} l S`,
    `${border} RG 104 ${baseline + 75} m 523 ${baseline + 75} l S`,
    `${muted} RG 104 ${baseline + 84} m 104 ${baseline} l 523 ${baseline} l S`,
    `${blue} RG 1.8 w ${points[0]} m ${points.slice(1).map((point) => `${point} l`).join(' ')} S`,
    text('1', 123, 315, 'F1', 8, muted),
    text('6', 496, 315, 'F1', 8, muted),
    text('Observation', 282, 315, 'F1', 8, muted),
  ];
}

function pageContent(page: number, pageCount: number): string {
  const section = sections[(page - 1) % sections.length];
  return [
    text('FOLVEN CANVAS RESEARCH NOTES', 54, 743, 'F2', 10, blue),
    `${border} RG 0.8 w 54 729 m 558 729 l S`,
    text(`SECTION ${String(page).padStart(2, '0')}`, 54, 698, 'F2', 9, muted),
    text(section.title, 54, 666, 'F2', 27),
    text('Working paper on document reading and annotation', 54, 642, 'F1', 11, muted),
    ...paragraph(section.paragraph, 54, 610),
    `0.94 0.96 0.98 rg 54 483 504 58 re f`,
    text('MODEL', 72, 522, 'F2', 9, blue),
    text(section.equation, 72, 501, 'F4', 12),
    ...figure(page),
    text(`Figure ${page}. ${section.caption}`, 54, 281, 'F1', 10, muted),
    text('Reading notes', 54, 236, 'F2', 13),
    ...paragraph('Trace the relationship in the model to the diagram or the text. Record a supporting passage, then identify a question that would help test the interpretation.', 54, 215),
    `${border} RG 0.7 w 54 153 m 558 153 l S`,
    `${border} RG 0.7 w 54 126 m 558 126 l S`,
    `${border} RG 0.7 w 54 99 m 558 99 l S`,
    `${border} RG 0.8 w 54 60 m 558 60 l S`,
    text('Folven Canvas sample paper', 54, 42, 'F1', 9, muted),
    text(`${page} / ${pageCount}`, 511, 42, 'F1', 9, muted),
  ].join('\n');
}

/** Creates a self-contained, uncompressed PDF using the standard PDF typefaces. */
export function generateSamplePdfBytes(pageCount = 12): Uint8Array {
  if (!Number.isSafeInteger(pageCount) || pageCount < 1) {
    throw new RangeError('PDF page count must be a positive integer');
  }

  const pageRefs = Array.from({ length: pageCount }, (_, index) => `${7 + index * 2} 0 R`);
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Count ${pageCount} /Kids [${pageRefs.join(' ')}] >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Times-Roman >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>',
  ];

  for (let index = 0; index < pageCount; index += 1) {
    const streamId = 8 + index * 2;
    const content = pageContent(index + 1, pageCount);
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R /F4 6 0 R >> >> /Contents ${streamId} 0 R >>`,
      `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    );
  }

  // The objects and streams contain ASCII only, so string and byte offsets match.
  let pdf = '%PDF-1.4\n';
  const offsets = ['0000000000 65535 f \n'];
  for (const [index, object] of objects.entries()) {
    offsets.push(`${String(pdf.length).padStart(10, '0')} 00000 n \n`);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }

  const xrefOffset = pdf.length;
  pdf += `xref\n0 ${offsets.length}\n${offsets.join('')}trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return new TextEncoder().encode(pdf);
}
