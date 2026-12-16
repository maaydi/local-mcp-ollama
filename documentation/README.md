# Local MCP Ollama

The project currently provides a minimal MCP adapter that answers protocol requests over stdio. **It does not expose delegation tools, contact Ollama, or start HTTP services yet.**

## Local development

Use Node.js 24 LTS and npm. From the project root:

```powershell
npm ci
npm run type-check
npm test
```

The test builds the adapter and launches it as an MCP client would. For an IDE or MCP inspector, use `node` as the command and pass the absolute path to the built `dist/adapter/index.js` as its argument. Launch Node directly so npm's output does not enter the MCP protocol stream. The adapter will wait for MCP input and has no tools to invoke at this stage.

- [Architecture](./ARCHITECTURE.md)
- [MVP specification](./SPECIFICATION.md)
- [Implementation plan](./plan.md)
