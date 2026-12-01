// The package ships no types; only what the feed reader uses is declared.
declare module "sax" {
  export interface Attribute {
    name: string;
    value: string;
    local: string;
    uri: string;
  }
  export interface Tag {
    name: string;
    local: string;
    uri: string;
    attributes: Record<string, Attribute>;
  }
  export interface SaxParser {
    onopentag: (tag: Tag) => void;
    onclosetag: (name: string) => void;
    ontext: (text: string) => void;
    oncdata: (text: string) => void;
    ondoctype: (doctype: string) => void;
    onerror: (error: Error) => void;
    write(chunk: string): SaxParser;
    close(): SaxParser;
  }
  const sax: { parser(strict: boolean, options?: { xmlns?: boolean }): SaxParser };
  export default sax;
}
