/** The diagram settings from config.mts, as vitepress-plugin-mermaid serves them. */
declare module 'virtual:mermaid-config' {
  import type { MermaidConfig } from 'mermaid';
  const config: MermaidConfig;
  export default config;
}
