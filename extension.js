const vscode = require("vscode");
const https = require("https");

function activate(context) {
  const cache = new Map();
  const CACHE_DURATION = 5 * 60 * 1000;

  const defaultResponse = {
    summary: "-",
    issueType: "-",
    status: "Error occurred while retrieving task details",
    customFields: {}
  };

  // Formats the field value according to its type
  function formatFieldValue(value) {
    if (value === null || value === undefined) {
      return null;
    }
    // Empty string
    if (typeof value === "string") {
      return value.trim() === "" ? null : value;
    }
    // Number
    if (typeof value === "number") {
      return String(value);
    }
    // Empty object
    if (typeof value === "object" && Object.keys(value).length === 0) {
      return null;
    }
    // User (has displayName)
    if (value.displayName) {
      return value.displayName;
    }
    // Parent issue (has key and fields with summary)
    if (value.key && value.fields?.summary) {
      const parentUrl = `${jiraBaseUrl}/browse/${value.key}`;
      return `${value.fields.summary} ([${value.key}](${parentUrl}))`;
    }
    // Issue link (only has key)
    if (value.key) {
      const issueUrl = `${jiraBaseUrl}/browse/${value.key}`;
      return `[${value.key}](${issueUrl})`;
    }
    // Timetracking (tiene originalEstimate, timeSpent o remainingEstimate)
    if (value.originalEstimate || value.timeSpent || value.remainingEstimate) {
      const parts = [];
      if (value.originalEstimate) parts.push(`Original: ${value.originalEstimate}`);
      if (value.timeSpent) parts.push(`Logged: ${value.timeSpent}`);
      if (value.remainingEstimate) parts.push(`Remaining: ${value.remainingEstimate}`);
      return parts.join(" | ");
    }
    // Empty or non-empty array
    if (Array.isArray(value)) {
      const items = value.map(v => v.name || v.displayName || v).filter(Boolean);
      return items.length > 0 ? items.join(", ") : null;
    }
    // Object with name (like status, priority)
    if (value.name) {
      return value.name;
    }
    // Fallback: null to avoid displaying unknown objects
    return null;
  }

  const config = vscode.workspace.getConfiguration("jiraIssueLinker");

  const issueRegex = /\b[A-Z]+-\d+\b/g;
  const jiraBaseUrl = config.get("jiraBaseURL") || "";
  const jiraApiTokenBase64 = config.get("jiraToken") || "";
  const fields = config.get("jiraFields") || {};
  const showHoverMessage = config.get("showHoverMessage") !== false;
  const copyPasteFormat = config.get("copyPasteFormat") || "markdown";

  function httpGet(url, headers) {
    return new Promise((resolve, reject) => {
      const req = https.get(url, { headers }, (res) => {
        let data = "";
        res.on("data", (chunk) => { data += chunk; });
        res.on("end", () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            try {
              resolve({ data: JSON.parse(data) });
            } catch (e) {
              reject(new Error("Invalid JSON response"));
            }
          } else {
            reject(new Error(`HTTP ${res.statusCode}: ${res.statusMessage}`));
          }
        });
      });
      req.on("error", reject);
    });
  }

  async function getTaskDetail(taskKey) {
    const cachedData = cache.get(taskKey);
    const now = Date.now();

    for (const [key, value] of cache.entries()) {
      if (now - value.timestamp >= CACHE_DURATION) {
        cache.delete(key);
      }
    }


    if (cachedData && (now - cachedData.timestamp) < CACHE_DURATION) {
      return cachedData.data;
    }

    if (!jiraApiTokenBase64) {
      vscode.window.showErrorMessage("JIRA API Token (Base64) is not set!");

      return defaultResponse;
    }

    try {
      const response = await httpGet(`${jiraBaseUrl}/rest/api/3/issue/${taskKey}`, {
        Authorization: `Basic ${jiraApiTokenBase64}`,
        Accept: "application/json",
      });

      const responseFields = response?.data?.fields ?? {};
      const data = {
        summary: responseFields.summary ?? "-",
        issueType: responseFields.issuetype?.name ?? "-",
        status: responseFields.status?.name ?? "-",
        customFields: {}
      };

      // Process dynamically configured fields
      for (const [fieldName, fieldId] of Object.entries(fields)) {
        const rawValue = responseFields[fieldId];
        data.customFields[fieldName] = formatFieldValue(rawValue);
      }

      cache.set(taskKey, { data, timestamp: now });

      return data;
    } catch (error) {
      vscode.window.showErrorMessage(`JIRA API request failed: ${error.message}`);

      cache.set(taskKey, {data: defaultResponse, timestamp: now});

      return defaultResponse;
    }
  }

  // Converts field name to readable format (camelCase -> Title Case)
  function formatFieldName(name) {
    return name
      .replace(/([A-Z])/g, ' $1')
      .replace(/^./, str => str.toUpperCase())
      .trim();
  }

  // Generates the issue details content
  function buildDetailsContent(taskKey, summary, issueType, status, customFields, format = "markdown") {
    const isMarkdown = format === "markdown";
    const formatLabel = (label) => isMarkdown ? `**${label}:**` : `${label}:`;
    const suffix = isMarkdown ? "  " : "";

    const lines = [
      `${formatLabel("Name")} ${summary}${suffix}`,
      `${formatLabel("Key")} ${taskKey}${suffix}`,
      `${formatLabel("Type")} ${issueType}${suffix}`,
      `${formatLabel("Status")} ${status}${suffix}`
    ];

    for (const [fieldName, fieldValue] of Object.entries(customFields)) {
      if (fieldValue !== null) {
        // In plain text, remove markdown links
        const value = isMarkdown ? fieldValue : fieldValue.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
        lines.push(`${formatLabel(formatFieldName(fieldName))} ${value}${suffix}`);
      }
    }

    return lines;
  }

  // Comando: Copiar detalles al clipboard
  const copyDetailsCommand = vscode.commands.registerCommand(
    'jiraIssueLinker.copyDetails',
    async (taskKey) => {
      const { summary, issueType, status, customFields } = await getTaskDetail(taskKey);
      const content = buildDetailsContent(taskKey, summary, issueType, status, customFields, copyPasteFormat).join('\n') + '\n';
      await vscode.env.clipboard.writeText(content);
      vscode.window.showInformationMessage(`Copied details for ${taskKey} to clipboard`);
    }
  );

  // Command: Paste details at cursor position
  const pasteDetailsCommand = vscode.commands.registerCommand(
    'jiraIssueLinker.pasteDetails',
    async (taskKey) => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        vscode.window.showErrorMessage('No active editor');
        return;
      }

      const { summary, issueType, status, customFields } = await getTaskDetail(taskKey);
      const content = buildDetailsContent(taskKey, summary, issueType, status, customFields, copyPasteFormat).join('\n') + '\n';

      await editor.edit((editBuilder) => {
        editBuilder.insert(editor.selection.active, content);
      });
    }
  );

  context.subscriptions.push(copyDetailsCommand, pasteDetailsCommand);

  const hoverProvider = {
    provideHover(document, position) {
      const range = document.getWordRangeAtPosition(position, /\b[A-Z]+-\d+\b/);
      if (!range) return;

      const taskKey = document.getText(range);

      return new Promise((resolve) => {
        getTaskDetail(taskKey).then(({ summary, issueType, status, customFields }) => {
          const detailsContent = buildDetailsContent(taskKey, summary, issueType, status, customFields);

          // Create action links with taskKey as argument
          const copyArg = encodeURIComponent(JSON.stringify(taskKey));
          const pasteArg = encodeURIComponent(JSON.stringify(taskKey));
          const actionsLine = `\n\n[📋 Copy](command:jiraIssueLinker.copyDetails?${copyArg}) |  [📝 Paste](command:jiraIssueLinker.pasteDetails?${pasteArg})`;

          const hoverContent = new vscode.MarkdownString(detailsContent.join('\n') + actionsLine);
          hoverContent.isTrusted = true; // Required for commands to work

          resolve(new vscode.Hover(hoverContent));
        });
      });
    },
  };

  const decorationType = vscode.window.createTextEditorDecorationType({
    textDecoration: "underline",
    cursor: "pointer"
  });

  function updateDecorations(editor) {
    if (!editor || !jiraBaseUrl) return;

    const text = editor.document.getText();
    const decorations = [];

    let match;
    while ((match = issueRegex.exec(text)) !== null) {
      const startPos = editor.document.positionAt(match.index);
      const endPos = editor.document.positionAt(match.index + match[0].length);
      const range = new vscode.Range(startPos, endPos);

      const decoration = { range };
      if (showHoverMessage) {
        decoration.hoverMessage = `**Task:** [${match[0]}](${jiraBaseUrl}/browse/${match[0]})`;
      }
      decorations.push(decoration);
    }

    editor.setDecorations(decorationType, decorations);
  }
  

  function triggerDecorationsForCurrentEditor() {
    const editor = vscode.window.activeTextEditor;
    if (editor) updateDecorations(editor);
  }

  vscode.workspace.onDidOpenTextDocument((document) => {
    const editor = vscode.window.activeTextEditor;
    if (editor && editor.document === document) {
      updateDecorations(editor);
    }
  }, null, context.subscriptions);

  vscode.workspace.onDidChangeTextDocument((event) => {
    const editor = vscode.window.activeTextEditor;
    if (editor && event.document === editor.document) {
      updateDecorations(editor);
    }
  }, null, context.subscriptions);

  vscode.window.onDidChangeActiveTextEditor((editor) => {
    if (editor) updateDecorations(editor);
  }, null, context.subscriptions);

  ["javascript", "html", "css", "markdown"].forEach((language) => {
    context.subscriptions.push(
      vscode.languages.registerHoverProvider({ scheme: "file", language }, hoverProvider)
    );
  });
  
  const linkProvider = vscode.languages.registerDocumentLinkProvider('*', {
    provideDocumentLinks(document) {
        const text = document.getText();
        const links = [];
        let match;
        while ((match = issueRegex.exec(text)) !== null) {
            const start = document.positionAt(match.index);
            const end = document.positionAt(match.index + match[0].length);
            const range = new vscode.Range(start, end);
            const link = vscode.Uri.parse(`${jiraBaseUrl}/browse/${match[0]}`); 

            links.push(new vscode.DocumentLink(range, link));
        }

        return links;
      },
  });

context.subscriptions.push(linkProvider);

  triggerDecorationsForCurrentEditor();
}

function deactivate() {}

module.exports = {
  activate,
  deactivate,
};
