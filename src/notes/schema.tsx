// D3.4 · The BlockNote schema notes are edited with: exactly the block
// vocabulary of blocks.ts (D3.1), nothing Markdown can't hold. Styles are bold,
// italic, strike and code (no underline or colours); headings stop at level 3.
import { BlockNoteSchema, createHeadingBlockSpec, defaultBlockSpecs, defaultInlineContentSpecs, defaultStyleSpecs } from "@blocknote/core";
import { createReactBlockSpec, createReactInlineContentSpec } from "@blocknote/react";
import { CALLOUT_KINDS } from "./blocks";
import { CalloutIcon, EquationView, OpaqueView, SourcePill, TableEmbedView } from "./customViews";

const CalloutSpec = createReactBlockSpec(
  { type: "callout", propSchema: { kind: { default: "NOTE", values: CALLOUT_KINDS } }, content: "inline" },
  {
    render: ({ block, editor, contentRef }) => (
      <div className={`callout callout-${block.props.kind.toLowerCase()}`}>
        <CalloutIcon kind={block.props.kind} onChange={(kind) => editor.updateBlock(block, { props: { kind } })} />
        <div className="callout-body" ref={contentRef} />
      </div>
    ),
  },
);

const EquationSpec = createReactBlockSpec(
  { type: "equation", propSchema: { tex: { default: "" } }, content: "none" },
  { render: ({ block, editor }) => <EquationView tex={block.props.tex} onChange={(tex) => editor.updateBlock(block, { props: { tex } })} /> },
);

const TableEmbedSpec = createReactBlockSpec(
  { type: "tableEmbed", propSchema: { spec: { default: "{}" } }, content: "none" },
  { render: ({ block, editor }) => <TableEmbedView spec={block.props.spec} onChange={(spec) => editor.updateBlock(block, { props: { spec } })} /> },
);

const OpaqueSpec = createReactBlockSpec(
  { type: "opaque", propSchema: { markdown: { default: "" } }, content: "none" },
  { render: ({ block }) => <OpaqueView markdown={block.props.markdown} /> },
);

const SourceLinkSpec = createReactInlineContentSpec(
  { type: "source", propSchema: { label: { default: "" }, ref: { default: "" } }, content: "none" },
  { render: ({ inlineContent }) => <SourcePill label={inlineContent.props.label} sref={inlineContent.props.ref} /> },
);

const { paragraph, quote, bulletListItem, numberedListItem, checkListItem, toggleListItem, codeBlock, table, image, divider } = defaultBlockSpecs;

export const noteSchema = BlockNoteSchema.create({
  blockSpecs: {
    paragraph, quote, bulletListItem, numberedListItem, checkListItem, toggleListItem, codeBlock, table, image, divider,
    heading: createHeadingBlockSpec({ levels: [1, 2, 3], allowToggleHeadings: false }),
    callout: CalloutSpec(),
    equation: EquationSpec(),
    tableEmbed: TableEmbedSpec(),
    opaque: OpaqueSpec(),
  },
  inlineContentSpecs: { text: defaultInlineContentSpecs.text, link: defaultInlineContentSpecs.link, source: SourceLinkSpec },
  styleSpecs: { bold: defaultStyleSpecs.bold, italic: defaultStyleSpecs.italic, strike: defaultStyleSpecs.strike, code: defaultStyleSpecs.code },
});

export type NoteEditor = typeof noteSchema.BlockNoteEditor;
export type BnBlock = typeof noteSchema.Block;
export type BnPartialBlock = typeof noteSchema.PartialBlock;
