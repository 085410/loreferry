# From a document to an answerable question

1. Create an account and open **Model connections**. Add a service, save the default chat and embedding models, and test each one. The chat model helps select relevant categories. The embedding model represents documents and queries in the same space.
2. Open **Knowledge bases → Create knowledge base**. Enter a name and, optionally, a short description of its subject. The description helps retrieve uncategorized files. Chunking and ranking use defaults.
3. Open the new library and upload a PDF, DOCX, Markdown or text file. You can start with uncategorized files. A category is optional. If you create one, describe when it should be searched and give three distinct example questions.
4. Look for the **Indexed** status. Click the filename to inspect the parser, available page count, OCR flag and extracted text. The parsed-text window shows up to 24,000 characters.
5. In **Search & evidence**, select a library or search all your libraries. Open a result to compare the original passage with the source. For PDFs, open the physical page where available. Highlights follow recorded geometry. Scores are ranking signals, not probabilities.
6. Use **MCP access** to issue a read-only token to a client that needs these sources. Revoking a token closes subsequent access. Removing a document or publishing a new revision invalidates previous evidence as appropriate.

The extended workspace is at `/advanced`. It includes conversation history, granular file/category scopes, reindexing, provider discovery and account settings. Use the language control in either workspace to switch between English and Simplified Chinese.
