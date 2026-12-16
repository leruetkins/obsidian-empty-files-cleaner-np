import {
  App,
  CachedMetadata,
  Modal,
  Notice,
  Plugin,
  TFile,
  ButtonComponent,
} from "obsidian";

const READ_BATCH_SIZE = 32;
declare const __PLUGIN_VERSION__: string | undefined;

export default class EmptyFilesCleaner extends Plugin {
  async onload() {
    const version =
      (typeof __PLUGIN_VERSION__ !== "undefined" && __PLUGIN_VERSION__) ||
      this.manifest?.version ||
      "";

    this.addRibbonIcon("trash-2", "Find empty files", () => {
      new EmptyFilesModal(this.app, version).open();
    });

    this.addCommand({
      id: "find-empty-files",
      name: "Find and delete empty files",
      callback: () => {
        new EmptyFilesModal(this.app, version).open();
      },
    });
  }
}

class EmptyFilesModal extends Modal {
  private emptyFiles: TFile[] = [];
  private checkedFiles: Set<string> = new Set();
  private contentCache: Map<string, string> = new Map();
  private listContainer: HTMLElement;
  private previewContainer: HTMLElement;
  private bodyContainer: HTMLElement;
  private deleteBtn: HTMLButtonElement;
  private activePreviewPath: string | null = null;
  private previewRequestId = 0;
  private isPreviewVisible = true;
  private confirmingDelete = false;
  private pluginVersion: string;

  constructor(app: App, pluginVersion = "") {
    super(app);
    this.pluginVersion = pluginVersion;
  }

  async onOpen() {
    const { contentEl, modalEl } = this;
    modalEl.addClass("empty-files-modal");
    modalEl.removeClass("empty-files-modal--wide");
    contentEl.empty();
    contentEl.addClass("empty-files-modal-content");

    // Header
    const header = contentEl.createDiv({ cls: "ef-header" });
    const versionSuffix = this.pluginVersion ? ` v${this.pluginVersion}` : "";
    header.createEl("h2", { text: `🗑️ Empty Files Cleaner NP${versionSuffix}` });
    const subtitleEl = header.createEl("p", {
      text: "Scanning your vault for empty notes...",
      cls: "ef-subtitle",
    });

    // Scanning indicator
    const scanningEl = contentEl.createDiv({
      cls: "ef-scanning",
      text: "⏳ Scanning...",
    });

    await this.scanEmptyFiles();

    scanningEl.remove();

    if (this.emptyFiles.length === 0) {
      subtitleEl.setText("Scan complete.");
      contentEl.createDiv({
        cls: "ef-empty-state",
        text: "✅ No empty files found! Your vault is clean.",
      });
      const footer = contentEl.createDiv({ cls: "ef-footer" });
      const closeBtn = new ButtonComponent(footer)
        .setButtonText("Close")
        .setCta()
        .onClick(() => this.close());
      closeBtn.buttonEl.addClass("ef-btn");
      return;
    }

    subtitleEl.setText(
      "Click a file to preview it on the right, or check files to delete."
    );

    // Stats bar
    const statsBar = contentEl.createDiv({ cls: "ef-stats" });
    const countEl = statsBar.createSpan({
      cls: "ef-count",
      text: `Found ${this.emptyFiles.length} empty file${
        this.emptyFiles.length !== 1 ? "s" : ""
      }`,
    });
    const togglePreviewBtn = statsBar.createEl("button", {
      cls: "ef-btn ef-btn-secondary ef-preview-toggle-btn",
      text: "Hide preview",
      attr: { "aria-pressed": "true" },
    });

    // Split layout: file list on the left, preview pane on the right
    this.bodyContainer = contentEl.createDiv({ cls: "ef-body" });
    const listPane = this.bodyContainer.createDiv({ cls: "ef-list-pane" });

    // Select all controls
    const controls = listPane.createDiv({ cls: "ef-controls" });

    const selectAllBtn = controls.createEl("button", {
      cls: "ef-btn ef-btn-secondary",
      text: "Select all",
    });
    const deselectAllBtn = controls.createEl("button", {
      cls: "ef-btn ef-btn-secondary",
      text: "Deselect all",
    });

    selectAllBtn.addEventListener("click", () => {
      this.emptyFiles.forEach((f) => this.checkedFiles.add(f.path));
      this.confirmingDelete = false;
      this.updateCheckboxes();
      this.updateDeleteButton();
    });

    deselectAllBtn.addEventListener("click", () => {
      this.checkedFiles.clear();
      this.confirmingDelete = false;
      this.updateCheckboxes();
      this.updateDeleteButton();
    });

    // File list
    this.listContainer = listPane.createDiv({ cls: "ef-list" });
    this.previewContainer = this.bodyContainer.createDiv({
      cls: "ef-preview-pane",
    });

    this.activePreviewPath = this.emptyFiles[0].path;
    this.renderFileList();
    this.setPreviewVisible(true, togglePreviewBtn);

    togglePreviewBtn.addEventListener("click", () => {
      this.setPreviewVisible(!this.isPreviewVisible, togglePreviewBtn);
    });

    // Footer with delete button
    const footer = contentEl.createDiv({ cls: "ef-footer" });

    this.deleteBtn = footer.createEl("button", {
      cls: "ef-btn ef-btn-danger",
      attr: { id: "ef-delete-btn", disabled: "true" },
      text: "Delete selected (0)",
    });

    const cancelBtn = footer.createEl("button", {
      cls: "ef-btn ef-btn-ghost",
      text: "Cancel",
    });

    cancelBtn.addEventListener("click", () => this.close());

    this.deleteBtn.addEventListener("click", () => {
      if (this.checkedFiles.size === 0) return;
      if (!this.confirmingDelete) {
        this.confirmingDelete = true;
        this.updateDeleteButton();
        return;
      }
      this.confirmingDelete = false;
      void this.deleteSelected(this.deleteBtn, countEl);
    });
  }

  private hasMetadataContent(cache: CachedMetadata | null): boolean {
    if (!cache) return false;
    return Boolean(
      cache.sections?.length ||
        cache.headings?.length ||
        cache.links?.length ||
        cache.embeds?.length ||
        cache.tags?.length ||
        cache.listItems?.length ||
        cache.frontmatter
    );
  }

  private async scanEmptyFiles() {
    const files = this.app.vault.getMarkdownFiles();
    const candidates: TFile[] = [];

    for (const file of files) {
      if (!this.hasMetadataContent(this.app.metadataCache.getFileCache(file))) {
        candidates.push(file);
      }
    }

    const emptyFiles: TFile[] = [];
    this.contentCache.clear();

    for (let i = 0; i < candidates.length; i += READ_BATCH_SIZE) {
      const batch = candidates.slice(i, i + READ_BATCH_SIZE);
      const results = await Promise.all(
        batch.map(async (file) => {
          try {
            const content = await this.app.vault.read(file);
            return content.trim() === "" ? { file, content } : null;
          } catch {
            return null;
          }
        })
      );

      for (const entry of results) {
        if (entry) {
          this.contentCache.set(entry.file.path, entry.content);
          emptyFiles.push(entry.file);
        }
      }
    }

    // Sort by path
    emptyFiles.sort((a, b) => a.path.localeCompare(b.path));
    this.emptyFiles = emptyFiles;
  }

  private renderFileList() {
    this.listContainer.empty();

    for (const file of this.emptyFiles) {
      const item = this.listContainer.createDiv({
        cls: "ef-item",
        attr: { "data-path": file.path },
      });
      if (file.path === this.activePreviewPath) {
        item.addClass("ef-item--active");
      }

      const checkbox = item.createEl("input", {
        type: "checkbox",
        cls: "ef-checkbox",
        attr: { "data-path": file.path },
      });

      checkbox.checked = this.checkedFiles.has(file.path);

      checkbox.addEventListener("change", () => {
        if (checkbox.checked) {
          this.checkedFiles.add(file.path);
        } else {
          this.checkedFiles.delete(file.path);
        }
        this.confirmingDelete = false;
        this.updateDeleteButton();
        this.selectPreviewFile(file);
      });

      const info = item.createDiv({ cls: "ef-item-info" });
      info.createSpan({ cls: "ef-item-name", text: file.basename });
      info.createSpan({ cls: "ef-item-path", text: file.path });

      const sizeBytes = this.getFileByteSize(file);
      item.createSpan({
        cls: "ef-item-size",
        text: this.formatByteSize(sizeBytes),
        attr: { "data-path": file.path },
      });

      item.addEventListener("click", (e) => {
        if ((e.target as HTMLElement).tagName !== "INPUT") {
          this.selectPreviewFile(file);
        }
      });
    }
  }

  private setPreviewVisible(visible: boolean, toggleBtn: HTMLButtonElement) {
    this.isPreviewVisible = visible;
    this.modalEl.toggleClass("empty-files-modal--wide", visible);
    this.bodyContainer.toggleClass("ef-body--no-preview", !visible);
    toggleBtn.setText(visible ? "Hide preview" : "Show preview");
    toggleBtn.setAttr("aria-pressed", String(visible));

    if (visible) {
      const file =
        this.emptyFiles.find((f) => f.path === this.activePreviewPath) ||
        this.emptyFiles[0] ||
        null;
      void this.renderPreview(file);
    }
  }

  private selectPreviewFile(file: TFile) {
    if (this.activePreviewPath === file.path) return;
    this.activePreviewPath = file.path;

    const items = this.listContainer.querySelectorAll<HTMLElement>(".ef-item");
    items.forEach((el) => {
      el.toggleClass("ef-item--active", el.dataset.path === file.path);
    });

    if (this.isPreviewVisible) {
      void this.renderPreview(file);
    }
  }

  private formatWhitespacePreview(content: string): string {
    return content
      .replace(/ /g, "·")
      .replace(/\t/g, "→   ")
      .replace(/\r/g, "␍")
      .replace(/\n/g, "↵\n")
      .replace(/\u00A0/g, "⍽")
      .replace(/\uFEFF/g, "[BOM]");
  }

  private getUtf8ByteLength(text: string): number {
    if (typeof TextEncoder !== "undefined") {
      return new TextEncoder().encode(text).length;
    }
    let bytes = 0;
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code < 0x80) {
        bytes += 1;
      } else if (code < 0x800) {
        bytes += 2;
      } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
        const next = text.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4;
          i++;
        } else {
          bytes += 3;
        }
      } else {
        bytes += 3;
      }
    }
    return bytes;
  }

  private getFileByteSize(file: TFile): number {
    const cached = this.contentCache.get(file.path);
    if (cached !== undefined) {
      return this.getUtf8ByteLength(cached);
    }
    return file.stat?.size ?? 0;
  }

  private formatByteSize(bytes: number): string {
    if (bytes < 1024) {
      return `${bytes} B`;
    }
    if (bytes < 1024 * 1024) {
      return `${(bytes / 1024).toFixed(1)} KB`;
    }
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  private buildPreviewContent(
    file: TFile,
    content: string | null,
    hasError = false
  ) {
    this.previewContainer.empty();

    const header = this.previewContainer.createDiv({
      cls: "ef-preview-header",
    });
    const titleWrap = header.createDiv({ cls: "ef-preview-title-wrap" });
    titleWrap.createDiv({
      cls: "ef-preview-eyebrow",
      text: "File preview",
    });
    titleWrap.createDiv({
      cls: "ef-preview-title",
      text: file.name,
    });
    titleWrap.createDiv({
      cls: "ef-preview-path",
      text: file.path !== file.name ? file.path : "Vault root",
    });

    const openBtn = header.createEl("button", {
      cls: "ef-btn ef-btn-secondary ef-preview-open-btn",
      text: "Open",
    });
    openBtn.addEventListener("click", () => {
      void (async () => {
        await this.app.workspace.getLeaf(false).openFile(file);
        this.close();
      })();
    });

    const metaEl = this.previewContainer.createDiv({
      cls: "ef-preview-meta",
    });
    const bodyEl = this.previewContainer.createDiv({
      cls: "ef-preview-body",
    });

    if (hasError || content === null) {
      metaEl.setText("Error reading file");
      bodyEl.createDiv({
        cls: "ef-preview-empty",
        text: "Could not read this file.",
      });
      return;
    }

    const bytes = this.getUtf8ByteLength(content);
    const sizeLabel = this.formatByteSize(bytes);

    if (content.length === 0) {
      metaEl.createSpan({
        cls: "ef-preview-badge ef-preview-badge--empty",
        text: `Empty · ${sizeLabel}`,
      });
      bodyEl.createDiv({
        cls: "ef-preview-empty",
        text: "File is completely empty (0 bytes).",
      });
      return;
    }

    const lineCount = content.split(/\r\n|\r|\n/).length;

    if (content.trim() === "") {
      metaEl.createSpan({
        cls: "ef-preview-badge ef-preview-badge--whitespace",
        text: `Whitespace only · ${sizeLabel} · ${lineCount} line${
          lineCount !== 1 ? "s" : ""
        }`,
      });
      bodyEl.createDiv({
        cls: "ef-preview-hint",
        text: "Showing whitespace characters (· space, → tab, ↵ newline):",
      });
      bodyEl.createEl("pre", {
        cls: "ef-preview-code ef-preview-whitespace",
        text: this.formatWhitespacePreview(content),
      });
      return;
    }

    metaEl.createSpan({
      cls: "ef-preview-badge ef-preview-badge--nonempty",
      text: `Has content · ${sizeLabel} · ${lineCount} line${
        lineCount !== 1 ? "s" : ""
      }`,
    });
    bodyEl.createEl("pre", {
      cls: "ef-preview-code",
      text: content,
    });
  }

  private async renderPreview(file: TFile | null) {
    const requestId = ++this.previewRequestId;

    if (!file) {
      this.previewContainer.empty();
      this.previewContainer.createDiv({
        cls: "ef-preview-empty",
        text: "Select a file on the left to preview its contents.",
      });
      return;
    }

    const cached = this.contentCache.get(file.path);
    if (cached !== undefined) {
      this.buildPreviewContent(file, cached);
    }

    try {
      const fresh = await this.app.vault.read(file);
      if (requestId !== this.previewRequestId) return;
      if (fresh !== cached) {
        this.contentCache.set(file.path, fresh);
        this.updateListItemSize(file.path, this.getUtf8ByteLength(fresh));
        this.buildPreviewContent(file, fresh);
      }
    } catch {
      if (requestId !== this.previewRequestId) return;
      if (cached === undefined) {
        this.buildPreviewContent(file, null, true);
      }
    }
  }

  private updateListItemSize(filePath: string, bytes: number) {
    const sizeEls =
      this.listContainer.querySelectorAll<HTMLElement>(".ef-item-size");
    sizeEls.forEach((el) => {
      if (el.dataset.path === filePath) {
        el.setText(this.formatByteSize(bytes));
      }
    });
  }

  private updateCheckboxes() {
    const checkboxes =
      this.listContainer.querySelectorAll<HTMLInputElement>(".ef-checkbox");
    checkboxes.forEach((cb) => {
      cb.checked = this.checkedFiles.has(cb.dataset.path || "");
    });
  }

  private updateDeleteButton() {
    const btn = this.deleteBtn;
    if (!btn) return;
    const count = this.checkedFiles.size;
    if (count === 0) {
      this.confirmingDelete = false;
      btn.setText("Delete selected (0)");
      btn.disabled = true;
      btn.toggleClass("ef-btn-danger--active", false);
      return;
    }
    btn.setText(
      this.confirmingDelete
        ? `Confirm move to trash (${count})?`
        : `Delete selected (${count})`
    );
    btn.disabled = false;
    btn.toggleClass("ef-btn-danger--active", true);
  }

  private async deleteSelected(
    deleteBtn: HTMLButtonElement,
    countEl: HTMLSpanElement
  ) {
    deleteBtn.disabled = true;
    deleteBtn.setText("Deleting...");

    let deleted = 0;
    const errors: string[] = [];

    for (const path of this.checkedFiles) {
      const file = this.app.vault.getAbstractFileByPath(path);
      if (file instanceof TFile) {
        try {
          // Re-check content right before trashing: never delete a non-empty file
          const content = await this.app.vault.read(file);
          if (content.trim() !== "") continue;
          await this.app.fileManager.trashFile(file);
          deleted++;
        } catch {
          errors.push(path);
        }
      }
    }

    if (errors.length > 0) {
      new Notice(`⚠️ Could not delete ${errors.length} file(s).`);
    }

    new Notice(
      `✅ Moved ${deleted} empty file${deleted !== 1 ? "s" : ""} to trash.`
    );

    // Refresh the list without rescanning the vault
    const failed = new Set(errors);
    this.emptyFiles = this.emptyFiles.filter(
      (f) => !this.checkedFiles.has(f.path) || failed.has(f.path)
    );
    this.checkedFiles.clear();

    if (this.emptyFiles.length === 0) {
      this.close();
      new Notice("✅ All selected empty files have been deleted!");
      return;
    }

    const nextPreview =
      this.emptyFiles.find((f) => f.path === this.activePreviewPath) ||
      this.emptyFiles[0];
    this.activePreviewPath = nextPreview.path;
    this.renderFileList();
    if (this.isPreviewVisible) {
      void this.renderPreview(nextPreview);
    }
    countEl.textContent = `Found ${this.emptyFiles.length} empty file${
      this.emptyFiles.length !== 1 ? "s" : ""
    }`;
    this.updateDeleteButton();
  }

  onClose() {
    this.contentCache.clear();
    this.contentEl.empty();
  }
}
