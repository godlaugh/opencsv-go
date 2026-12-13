import { setupCopyEditor } from "./copy-editor.js";
import { recoveryStore } from "./recovery-store.js";
import { mountWorkbench } from "./workbench.js";
import { createRangeUpload } from "./range-upload.js";
import { createLargeViews, queryIdentity, sameQueryIdentity, acceptLargeSearchProgress } from "./large-views.js";
import { normalizeFilterBody, storedFilterBody, filterBodySignature } from "./filter-presets.js";
import { replaySortOrder } from "./sort-replay.js";
import { openPresetStore } from "./preset-store.js";
import { readFilterLiteral } from "./query-transport.js";

let initialStoredLocale = null;
try { initialStoredLocale = localStorage.getItem("opencsv-locale"); } catch {}
const initialLocaleLoad = Promise.all([
  import("./locales/en.js").then((mod) => ["en", mod.default || {}]).catch(() => ["en", {}]),
  initialStoredLocale && initialStoredLocale !== "en" && /^[a-z]{2}(?:-[a-z]{2})?$/.test(initialStoredLocale)
    ? import(`./locales/${initialStoredLocale}.js`).then((mod) => [initialStoredLocale, mod.default || {}]).catch(() => null)
    : Promise.resolve(null),
]);
const [presetStore, initialLocaleEntries] = await Promise.all([openPresetStore(), initialLocaleLoad]);

const fileTransfers = new Map();
const pendingFileTransfers = new Map();
let pendingOpenFile = null;
let encodingReopenTarget = null;
let workbookReopenTarget = null;
let workbookRegionBusy = false;
const largeFindJobs = new Map();
const largeFindStarts = new Map();
const largeValueStarts = new Map();
const largeViews = createLargeViews({
  sortFailureMessage: () => t("largeView.sortFailed"),
  onChange: job => applyLargeViewStatus(job),
  onPending: id => { if (id === documentId) syncLargeViewUI(); },
  onError: (id, generation, error) => {
    if (id !== documentId || generation !== largeRead?.generation) return;
    largeViewError = error.message;
    syncLargeViewUI();
  },
});

const workbench = mountWorkbench({
  openDialog: options => {
    pendingOpenFile = null;
    encodingReopenTarget = options.reopen && options.reopen !== "workbook"
      ? { id: documentId, generation: largeRead?.generation, activation: documentActivationVersion } : null;
    workbookReopenTarget = options.reopen === "workbook"
      ? { id: documentId, generation: largeRead?.generation, activation: documentActivationVersion } : null;
  },
  closeOpen: () => { pendingOpenFile = null; encodingReopenTarget = null; workbookReopenTarget = null; },
  workbookRegion: () => {
    if (!documentId || !metadata?.workbook || dirty || largeReadControl || workbookRegionBusy) return;
    workbench.openFileDialog({ reopen: "workbook", path: metadata.path || activeFileEntry?.name || "",
      numberFormatRegion: metadata.workbook.numberFormatRegion });
  },
  openPathChanged: () => { pendingOpenFile = null; },
  command: (id) => executeCommand(id),
  find: () => focusFindInput(),
  home: () => setViewMode("grid"),
  focusGrid: () => canvas.focus(),
  scroll: (axis, value) => {
    if (axis === "x") scrollX = Math.max(0, Math.min(maxHorizontalScroll(), value));
    else scrollY = Math.max(0, Math.min(maxVerticalScroll(), value));
    if (editing) commitEditor();
    draw();
  },
});

const canvas = document.querySelector("#grid");
const ctx = canvas.getContext("2d");
const headerCanvas = document.querySelector("#gridHeader");
const headerCtx = headerCanvas.getContext("2d");
const editor = document.querySelector("#editor");
const status = document.querySelector("#status");
const statusbar = document.querySelector("#statusbar");
const encodingStatus = document.querySelector("#encodingStatus");
const lineEndingStatus = document.querySelector("#lineEndingStatus");
const delimiterStatus = document.querySelector("#delimiterStatus");
const quoteStatus = document.querySelector("#quoteStatus");
const headerStatus = document.querySelector("#headerStatus");
const workbookSheetSelect = document.querySelector("#workbookSheetSelect");
const workbookViewBar = document.querySelector("#workbookViewBar");
const workbookTabs = document.querySelector("#workbookTabs");
const workbookMergeMembers = document.querySelector("#workbookMergeMembers");
const mergeMatchingSheetsCheckbox = document.querySelector("#mergeMatchingSheetsCheckbox");
const readOnlyStatus = document.querySelector("#readOnlyStatus");
const syncCopyEditor = setupCopyEditor({ t, tf, parseTSV,
  openQuery(payload) {
    beginDocumentActivation();
    captureActiveOpenFileTabState();
    saveCurrentScrollPosition();
    documentId = payload.documentId;
    metadata = payload.document.metadata;
    readOnly = true;
    externalFileChanged = false;
    clearStructureClipboard();
    loadDocument(payload.document, payload.largeRead, payload.largeView);
    const name = t("copyEdit.queryName") + " · " + documentId;
    updateFileList(name, name, totalRows, { remember: false, documentId, sourceKind: payload.sourceKind });
    document.body.dataset.openDisplayName = name;
    draw();
    canvas.focus();
  },
  replaced(notice) {
    applyLargeReadStatus({ ...largeRead, state: "stale", totalRowsFinal: false, availableRows: 0 });
    status.textContent = notice;
    alert(notice);
  },
  selection: () => {
    if (largeRead?.state !== "ready" || !largeRead.editVersion) return null;
    return { documentId, generation: largeRead.generation, version: largeRead.editVersion,
      row: rowSource.get(selected.row) ?? (largeView?.active ? -1 : selected.row + dataStartRow), column: sourceColFor(selected.col) };
  },
});
const largeReadBar = document.querySelector("#largeReadBar");
const largeReadMode = document.querySelector("#largeReadMode");
const largeReadState = document.querySelector("#largeReadState");
const largeReadProgress = document.querySelector("#largeReadProgress");
const largeReadCounts = document.querySelector("#largeReadCounts");
const largeReadMessage = document.querySelector("#largeReadMessage");
const workbookNotice = document.querySelector("#workbookNotice");
const largeViewBar = document.querySelector("#largeViewBar");
const largeViewTitle = document.querySelector("#largeViewTitle");
const largeViewState = document.querySelector("#largeViewState");
const largeViewProgress = document.querySelector("#largeViewProgress");
const largeViewCounts = document.querySelector("#largeViewCounts");
const largeViewMessage = document.querySelector("#largeViewMessage");
const cancelLargeViewButton = document.querySelector("#cancelLargeViewButton");
const cancelIndexButton = document.querySelector("#cancelIndexButton");
const retryIndexButton = document.querySelector("#retryIndexButton");
const largeReadRowLabel = document.querySelector("#largeReadRowLabel");
const largeReadRowInput = document.querySelector("#largeReadRowInput");
const largeReadGoButton = document.querySelector("#largeReadGoButton");
const externalStatus = document.querySelector("#externalStatus");
const aggregateStatusButton = document.querySelector("#aggregateStatusButton");
const formatPresetSelect = document.querySelector("#formatPresetSelect");
const saveFormatPresetButton = document.querySelector("#saveFormatPresetButton");
const applyFormatPresetButton = document.querySelector("#applyFormatPresetButton");
const formatRuleInput = document.querySelector("#formatRuleInput");
const saveFormatRuleButton = document.querySelector("#saveFormatRuleButton");
const columnName = document.querySelector("#columnName");
const hiddenColumnSummary = document.querySelector("#hiddenColumnSummary");
const showHiddenColumnsButton = document.querySelector("#showHiddenColumnsButton");
const columnType = document.querySelector("#columnType");
const columnNulls = document.querySelector("#columnNulls");
const columnDistinct = document.querySelector("#columnDistinct");
const cellQuote = document.querySelector("#cellQuote");
const formatSummary = document.querySelector("#formatSummary");
const cellValueInput = document.querySelector("#cellValueInput");
const cellValueStats = document.querySelector("#cellValueStats");
const openCellValueDialogButton = document.querySelector("#openCellValueDialogButton");
const toggleCellValueLargeButton = document.querySelector("#toggleCellValueLargeButton");
const revertCellValueButton = document.querySelector("#revertCellValueButton");
const applyCellValueButton = document.querySelector("#applyCellValueButton");
const openCellLink = document.querySelector("#openCellLink");
const cellLinkAudit = document.querySelector("#cellLinkAudit");
const cellLinkProtocol = document.querySelector("#cellLinkProtocol");
const cellLinkTarget = document.querySelector("#cellLinkTarget");
const linkConfirmDialog = document.querySelector("#linkConfirmDialog");
const linkConfirmProtocol = document.querySelector("#linkConfirmProtocol");
const linkConfirmTarget = document.querySelector("#linkConfirmTarget");
const linkConfirmRemember = document.querySelector("#linkConfirmRemember");
const cancelOpenLinkButton = document.querySelector("#cancelOpenLinkButton");
const confirmOpenLinkButton = document.querySelector("#confirmOpenLinkButton");
const cellSeparatorInput = document.querySelector("#cellSeparatorInput");
const toggleCellQuoteButton = document.querySelector("#toggleCellQuoteButton");
const fileList = document.querySelector("#fileList");
const openForm = document.querySelector("#openForm");
const openButton = document.querySelector("#openButton");
const pathInput = document.querySelector("#pathInput");
const fileInput = document.querySelector("#fileInput");
const largeEncodingButton = document.querySelector("#largeEncodingButton");
workbench.setIcon(largeEncodingButton, "settings-2", true);
const commandInput = document.querySelector("#commandInput");
const replaceInput = document.querySelector("#replaceInput");
const copyFormatSelect = document.querySelector("#copyFormatSelect");
const copyFormatButton = document.querySelector("#copyFormatButton");
const copyHeadersToggle = document.querySelector("#copyHeadersToggle");
const filterButton = document.querySelector("#filterButton");
const recentFilterSelect = document.querySelector("#recentFilterSelect");
const filterBuilderButton = document.querySelector("#filterBuilderButton");
const sortButton = document.querySelector("#sortButton");
const findButton = document.querySelector("#findButton");
const cancelFindButton = document.querySelector("#cancelFindButton");
const findPrevButton = document.querySelector("#findPrevButton");
const findNextButton = document.querySelector("#findNextButton");
const findMatchCount = document.querySelector("#findMatchCount");
const viewChips = document.querySelector("#viewChips");
const replacePreviewButton = document.querySelector("#replacePreviewButton");
const replaceButton = document.querySelector("#replaceButton");
const replaceAllButton = document.querySelector("#replaceAllButton");
const findCaseButton = document.querySelector("#findCaseButton");
const findWholeButton = document.querySelector("#findWholeButton");
const findRegexButton = document.querySelector("#findRegexButton");
const findSelectionButton = document.querySelector("#findSelectionButton");
const findScopeSelect = document.querySelector("#findScopeSelect");
const findSourcePreview = document.querySelector("#findSourcePreview");
const findSourceCoordinate = document.querySelector("#findSourceCoordinate");
const findSourceValue = document.querySelector("#findSourceValue");
const findRevealButton = document.querySelector("#findRevealButton");
const diffButton = document.querySelector("#diffButton");
const exportFormatSelect = document.querySelector("#exportFormatSelect");
const exportButton = document.querySelector("#exportButton");
const exportXlsxButton = document.querySelector("#exportXlsxButton");
const saveButton = document.querySelector("#saveButton");
const saveAsButton = document.querySelector("#saveAsButton");
const restoreBackupButton = document.querySelector("#restoreBackupButton");
const readOnlyButton = document.querySelector("#readOnlyButton");
const commandButtons = Array.from(document.querySelectorAll("[data-command]"));
const gridFrame = document.querySelector(".grid-frame");
const editorGroups = document.querySelector("#editorGroups");
const primaryEditorGroup = document.querySelector("#primaryEditorGroup");
const secondaryEditorGroup = document.querySelector("#secondaryEditorGroup");
const primaryEditorGroupBody = document.querySelector("#primaryEditorGroupBody");
const secondaryEditorGroupBody = document.querySelector("#secondaryEditorGroupBody");
const primaryEditorGroupTitle = document.querySelector("#primaryEditorGroupTitle");
const primaryEditorGroupMeta = document.querySelector("#primaryEditorGroupMeta");
const secondaryEditorGroupTitle = document.querySelector("#secondaryEditorGroupTitle");
const secondaryEditorGroupMeta = document.querySelector("#secondaryEditorGroupMeta");
const primaryEditorTab = document.querySelector("#primaryEditorTab");
const secondaryEditorTab = document.querySelector("#secondaryEditorTab");
const primaryEditorGroupEmpty = document.querySelector("#primaryEditorGroupEmpty");
const secondaryEditorGroupEmpty = document.querySelector("#secondaryEditorGroupEmpty");
const secondaryEditorGroupPreview = document.querySelector("#secondaryEditorGroupPreview");
const secondaryEditorGroupFile = document.querySelector("#secondaryEditorGroupFile");
const secondaryEditorGroupView = document.querySelector("#secondaryEditorGroupView");
const secondaryEditorGroupSelection = document.querySelector("#secondaryEditorGroupSelection");
const splitEditorButton = document.querySelector("#splitEditorButton");
const splitOrientationButton = document.querySelector("#splitOrientationButton");
const focusEditorGroupButton = document.querySelector("#focusEditorGroupButton");
const moveEditorTabButton = document.querySelector("#moveEditorTabButton");
const closeSplitEditorButton = document.querySelector("#closeSplitEditorButton");
const focusSecondaryGroupButton = document.querySelector("#focusSecondaryGroupButton");
const closeSecondaryGroupButton = document.querySelector("#closeSecondaryGroupButton");
const gridTabButton = document.querySelector("#gridTabButton");
const sqlTabButton = document.querySelector("#sqlTabButton");
const profileTabButton = document.querySelector("#profileTabButton");
const settingsTabButton = document.querySelector("#settingsTabButton");
const shortcutsTabButton = document.querySelector("#shortcutsTabButton");
const paletteButton = document.querySelector("#paletteButton");
const sqlPanel = document.querySelector("#sqlPanel");
const sqlInput = document.querySelector("#sqlInput");
const runSqlButton = document.querySelector("#runSqlButton");
const cancelSqlButton = document.querySelector("#cancelSqlButton");
const sqlResultFormatSelect = document.querySelector("#sqlResultFormatSelect");
const openSqlResultButton = document.querySelector("#openSqlResultButton");
const copySqlResultButton = document.querySelector("#copySqlResultButton");
const exportSqlResultButton = document.querySelector("#exportSqlResultButton");
const sqlPaneSizeInput = document.querySelector("#sqlPaneSizeInput");
const sqlHistoryList = document.querySelector("#sqlHistoryList");
const clearSqlHistoryButton = document.querySelector("#clearSqlHistoryButton");
const sqlResult = document.querySelector("#sqlResult");
const diffPanel = document.querySelector("#diffPanel");
const leftDiffPath = document.querySelector("#leftDiffPath");
const rightDiffPath = document.querySelector("#rightDiffPath");
const runDiffButton = document.querySelector("#runDiffButton");
const diffIgnoreCase = document.querySelector("#diffIgnoreCase");
const diffIgnoreCaseLabel = document.querySelector("#diffIgnoreCaseLabel");
const diffIgnoreWhitespace = document.querySelector("#diffIgnoreWhitespace");
const diffIgnoreWhitespaceLabel = document.querySelector("#diffIgnoreWhitespaceLabel");
const diffMatchHeaders = document.querySelector("#diffMatchHeaders");
const diffMatchHeadersLabel = document.querySelector("#diffMatchHeadersLabel");
const diffKeyColumn = document.querySelector("#diffKeyColumn");
const diffIgnoredColumns = document.querySelector("#diffIgnoredColumns");
const diffPrevButton = document.querySelector("#diffPrevButton");
const diffNextButton = document.querySelector("#diffNextButton");
const diffStatusFilter = document.querySelector("#diffStatusFilter");
const diffSearchInput = document.querySelector("#diffSearchInput");
const diffSortSelect = document.querySelector("#diffSortSelect");
const diffSortDirectionButton = document.querySelector("#diffSortDirectionButton");
const diffClearFilterButton = document.querySelector("#diffClearFilterButton");
const diffRightTextMode = document.querySelector("#diffRightTextMode");
const diffRightTextModeLabel = document.querySelector("#diffRightTextModeLabel");
const diffRightText = document.querySelector("#diffRightText");
const diffPasteClipboardButton = document.querySelector("#diffPasteClipboardButton");
const diffSummary = document.querySelector("#diffSummary");
const diffResult = document.querySelector("#diffResult");
const profilePanel = document.querySelector("#profilePanel");
const runProfileButton = document.querySelector("#runProfileButton");
const cancelProfileButton = document.querySelector("#cancelProfileButton");
const toggleProfileSchemaButton = document.querySelector("#toggleProfileSchemaButton");
const saveProfileSchemaButton = document.querySelector("#saveProfileSchemaButton");
const resetProfileSchemaButton = document.querySelector("#resetProfileSchemaButton");
const profileSchemaStatus = document.querySelector("#profileSchemaStatus");
const profileSchemaNameInput = document.querySelector("#profileSchemaNameInput");
const savedProfileSchemaSelect = document.querySelector("#savedProfileSchemaSelect");
const applyProfileSchemaButton = document.querySelector("#applyProfileSchemaButton");
const deleteProfileSchemaButton = document.querySelector("#deleteProfileSchemaButton");
const exportProfileSchemasButton = document.querySelector("#exportProfileSchemasButton");
const showImportProfileSchemasButton = document.querySelector("#showImportProfileSchemasButton");
const profileSchemaImportPanel = document.querySelector("#profileSchemaImportPanel");
const profileSchemaImportText = document.querySelector("#profileSchemaImportText");
const applyProfileSchemaImportButton = document.querySelector("#applyProfileSchemaImportButton");
const cancelProfileSchemaImportButton = document.querySelector("#cancelProfileSchemaImportButton");
const profileSchemaInput = document.querySelector("#profileSchemaInput");
const profileRuleNameInput = document.querySelector("#profileRuleNameInput");
const profileRuleColumnInput = document.querySelector("#profileRuleColumnInput");
const profileRuleTypeSelect = document.querySelector("#profileRuleTypeSelect");
const profileRuleRequiredToggle = document.querySelector("#profileRuleRequiredToggle");
const profileRuleUniqueToggle = document.querySelector("#profileRuleUniqueToggle");
const profileRuleEnumInput = document.querySelector("#profileRuleEnumInput");
const profileRulePatternInput = document.querySelector("#profileRulePatternInput");
const profileRuleDefaultInput = document.querySelector("#profileRuleDefaultInput");
const profileRuleMinInput = document.querySelector("#profileRuleMinInput");
const profileRuleMaxInput = document.querySelector("#profileRuleMaxInput");
const profileRuleExclusiveMinToggle = document.querySelector("#profileRuleExclusiveMinToggle");
const profileRuleExclusiveMaxToggle = document.querySelector("#profileRuleExclusiveMaxToggle");
const profileRuleMinLengthInput = document.querySelector("#profileRuleMinLengthInput");
const profileRuleMaxLengthInput = document.querySelector("#profileRuleMaxLengthInput");
const saveProfileRuleButton = document.querySelector("#saveProfileRuleButton");
const clearProfileRuleButton = document.querySelector("#clearProfileRuleButton");
const profileRuleList = document.querySelector("#profileRuleList");
const profileSummary = document.querySelector("#profileSummary");
const profileColumns = document.querySelector("#profileColumns");
const profileIssues = document.querySelector("#profileIssues");
const settingsPanel = document.querySelector("#settingsPanel");
const settingsSearch = document.querySelector("#settingsSearch");
const settingsEmpty = document.querySelector("#settingsEmpty");
const settingsModifiedBadge = document.querySelector("#settingsModifiedBadge");
const settingsLocaleTitle = document.querySelector("#settingsLocaleTitle");
const settingsLocaleSummary = document.querySelector("#settingsLocaleSummary");
const localeSelect = document.querySelector("#localeSelect");
const localeSelectLabel = document.querySelector("#localeSelectLabel");
const resetLocaleButton = document.querySelector("#resetLocaleButton");
const settingsQuoteSummary = document.querySelector("#settingsQuoteSummary");
const delimiterSelect = document.querySelector("#delimiterSelect");
const delimiterCustomInput = document.querySelector("#delimiterCustomInput");
const applyDelimiterButton = document.querySelector("#applyDelimiterButton");
const encodingSelect = document.querySelector("#encodingSelect");
const applyEncodingButton = document.querySelector("#applyEncodingButton");
const quoteModeSelect = document.querySelector("#quoteModeSelect");
const quoteCharSelect = document.querySelector("#quoteCharSelect");
const quoteEscapeSelect = document.querySelector("#quoteEscapeSelect");
const applyQuotePolicyButton = document.querySelector("#applyQuotePolicyButton");
const lineEndingSelect = document.querySelector("#lineEndingSelect");
const applyLineEndingButton = document.querySelector("#applyLineEndingButton");
const quoteHeaderRuleToggle = document.querySelector("#quoteHeaderRuleToggle");
const quoteBodyRuleToggle = document.querySelector("#quoteBodyRuleToggle");
const quoteColumnRuleToggle = document.querySelector("#quoteColumnRuleToggle");
const addQuoteCellRuleButton = document.querySelector("#addQuoteCellRuleButton");
const addNoQuoteCellRuleButton = document.querySelector("#addNoQuoteCellRuleButton");
const clearCellQuoteRuleButton = document.querySelector("#clearCellQuoteRuleButton");
const quoteSelectionRuleButton = document.querySelector("#quoteSelectionRuleButton");
const noQuoteSelectionRuleButton = document.querySelector("#noQuoteSelectionRuleButton");
const clearSelectionQuoteRuleButton = document.querySelector("#clearSelectionQuoteRuleButton");
const quoteRuleColumnInput = document.querySelector("#quoteRuleColumnInput");
const quoteRuleColumnActionSelect = document.querySelector("#quoteRuleColumnActionSelect");
const applyQuoteColumnRuleButton = document.querySelector("#applyQuoteColumnRuleButton");
const quoteRuleColumnPatternInput = document.querySelector("#quoteRuleColumnPatternInput");
const quoteRuleColumnPatternModeSelect = document.querySelector("#quoteRuleColumnPatternModeSelect");
const quoteRuleColumnPatternActionSelect = document.querySelector("#quoteRuleColumnPatternActionSelect");
const applyQuoteColumnPatternRuleButton = document.querySelector("#applyQuoteColumnPatternRuleButton");
const quoteRuleValuePatternInput = document.querySelector("#quoteRuleValuePatternInput");
const quoteRuleValuePatternModeSelect = document.querySelector("#quoteRuleValuePatternModeSelect");
const quoteRuleValuePatternActionSelect = document.querySelector("#quoteRuleValuePatternActionSelect");
const previewQuoteValuePatternRuleButton = document.querySelector("#previewQuoteValuePatternRuleButton");
const applyQuoteValuePatternRuleButton = document.querySelector("#applyQuoteValuePatternRuleButton");
const quoteRuleRowStartInput = document.querySelector("#quoteRuleRowStartInput");
const quoteRuleRowEndInput = document.querySelector("#quoteRuleRowEndInput");
const quoteRuleRowActionSelect = document.querySelector("#quoteRuleRowActionSelect");
const applyQuoteRowRangeRuleButton = document.querySelector("#applyQuoteRowRangeRuleButton");
const quoteRuleRowInput = document.querySelector("#quoteRuleRowInput");
const quoteRuleColInput = document.querySelector("#quoteRuleColInput");
const quoteRuleActionSelect = document.querySelector("#quoteRuleActionSelect");
const applyQuoteCoordinateRuleButton = document.querySelector("#applyQuoteCoordinateRuleButton");
const exportQuoteRulesButton = document.querySelector("#exportQuoteRulesButton");
const showImportQuoteRulesButton = document.querySelector("#showImportQuoteRulesButton");
const resetQuotePolicyButton = document.querySelector("#resetQuotePolicyButton");
const quoteRuleList = document.querySelector("#quoteRuleList");
const quoteRulesImportPanel = document.querySelector("#quoteRulesImportPanel");
const quoteRulesImportText = document.querySelector("#quoteRulesImportText");
const applyQuoteRulesImportButton = document.querySelector("#applyQuoteRulesImportButton");
const cancelQuoteRulesImportButton = document.querySelector("#cancelQuoteRulesImportButton");
const settingsThemeSummary = document.querySelector("#settingsThemeSummary");
const themePreferenceSelect = document.querySelector("#themePreferenceSelect");
const resetThemePreferenceButton = document.querySelector("#resetThemePreferenceButton");
const settingsRefreshSummary = document.querySelector("#settingsRefreshSummary");
const autoRefreshModeSelect = document.querySelector("#autoRefreshModeSelect");
const resetAutoRefreshButton = document.querySelector("#resetAutoRefreshButton");
const settingsUpdateSummary = document.querySelector("#settingsUpdateSummary");
const updateCheckModeSelect = document.querySelector("#updateCheckModeSelect");
const checkForUpdatesButton = document.querySelector("#checkForUpdatesButton");
const resetUpdateChecksButton = document.querySelector("#resetUpdateChecksButton");
const updateCheckResult = document.querySelector("#updateCheckResult");
const settingsLinkSummary = document.querySelector("#settingsLinkSummary");
const customLinkProtocolsInput = document.querySelector("#customLinkProtocolsInput");
const applyCustomLinkProtocolsButton = document.querySelector("#applyCustomLinkProtocolsButton");
const resetCustomLinkProtocolsButton = document.querySelector("#resetCustomLinkProtocolsButton");
const settingsAppearanceSummary = document.querySelector("#settingsAppearanceSummary");
const gridFontSelect = document.querySelector("#gridFontSelect");
const gridFontSizeInput = document.querySelector("#gridFontSizeInput");
const gridRowHeightSelect = document.querySelector("#gridRowHeightSelect");
const textEditorFontSelect = document.querySelector("#textEditorFontSelect");
const textEditorFontSizeInput = document.querySelector("#textEditorFontSizeInput");
const resetEditorAppearanceButton = document.querySelector("#resetEditorAppearanceButton");
const settingsFormatSummary = document.querySelector("#settingsFormatSummary");
const settingsPresetList = document.querySelector("#settingsPresetList");
const settingsViewsSummary = document.querySelector("#settingsViewsSummary");
const settingsSavedViewList = document.querySelector("#settingsSavedViewList");
const filterHistoryLimitSelect = document.querySelector("#filterHistoryLimitSelect");
const clearRecentFiltersButton = document.querySelector("#clearRecentFiltersButton");
const resetSavedViewsButton = document.querySelector("#resetSavedViewsButton");
const exportSavedViewsButton = document.querySelector("#exportSavedViewsButton");
const showImportSavedViewsButton = document.querySelector("#showImportSavedViewsButton");
const savedViewImportPanel = document.querySelector("#savedViewImportPanel");
const savedViewImportText = document.querySelector("#savedViewImportText");
const applySavedViewImportButton = document.querySelector("#applySavedViewImportButton");
const cancelSavedViewImportButton = document.querySelector("#cancelSavedViewImportButton");
const resetFormatPresetsButton = document.querySelector("#resetFormatPresetsButton");
const exportFormatPresetsButton = document.querySelector("#exportFormatPresetsButton");
const showImportFormatPresetsButton = document.querySelector("#showImportFormatPresetsButton");
const formatPresetImportPanel = document.querySelector("#formatPresetImportPanel");
const formatPresetImportText = document.querySelector("#formatPresetImportText");
const applyFormatPresetImportButton = document.querySelector("#applyFormatPresetImportButton");
const cancelFormatPresetImportButton = document.querySelector("#cancelFormatPresetImportButton");
const commandPalette = document.querySelector("#commandPalette");
const paletteInput = document.querySelector("#paletteInput");
const paletteList = document.querySelector("#paletteList");
const shortcutsPanel = document.querySelector("#shortcutsPanel");
const shortcutPresetSelect = document.querySelector("#shortcutPresetSelect");
const applyShortcutPresetButton = document.querySelector("#applyShortcutPresetButton");
const macroSummary = document.querySelector("#macroSummary");
const playMacroButton = document.querySelector("#playMacroButton");
const clearMacroButton = document.querySelector("#clearMacroButton");
const shortcutsSearch = document.querySelector("#shortcutsSearch");
const shortcutsList = document.querySelector("#shortcutsList");
const closeShortcutsButton = document.querySelector("#closeShortcutsButton");
const exportShortcutsButton = document.querySelector("#exportShortcutsButton");
const showImportShortcutsButton = document.querySelector("#showImportShortcutsButton");
const resetAllShortcutsButton = document.querySelector("#resetAllShortcutsButton");
const shortcutImportPanel = document.querySelector("#shortcutImportPanel");
const shortcutImportText = document.querySelector("#shortcutImportText");
const applyShortcutImportButton = document.querySelector("#applyShortcutImportButton");
const cancelShortcutImportButton = document.querySelector("#cancelShortcutImportButton");
const aboutSupportPanel = document.querySelector("#aboutSupportPanel");
const closeAboutSupportButton = document.querySelector("#closeAboutSupportButton");
const aboutUpdateSummary = document.querySelector("#aboutUpdateSummary");
const aboutUpdateResult = document.querySelector("#aboutUpdateResult");
const aboutOpenSettingsButton = document.querySelector("#aboutOpenSettingsButton");
const aboutKeyboardShortcutsButton = document.querySelector("#aboutKeyboardShortcutsButton");
const aboutCheckUpdatesButton = document.querySelector("#aboutCheckUpdatesButton");
const saveAsPanel = document.querySelector("#saveAsPanel");
const saveAsPath = document.querySelector("#saveAsPath");
const closeSaveAsButton = document.querySelector("#closeSaveAsButton");
const cancelSaveAsButton = document.querySelector("#cancelSaveAsButton");
const confirmSaveAsButton = document.querySelector("#confirmSaveAsButton");
const restoreBackupPanel = document.querySelector("#restoreBackupPanel");
const restoreBackupList = document.querySelector("#restoreBackupList");
const closeRestoreBackupButton = document.querySelector("#closeRestoreBackupButton");
const cancelRestoreBackupButton = document.querySelector("#cancelRestoreBackupButton");
const refreshRestoreBackupsButton = document.querySelector("#refreshRestoreBackupsButton");
const dirtyClosePanel = document.querySelector("#dirtyClosePanel");
const closeDirtyCloseButton = document.querySelector("#closeDirtyCloseButton");
const cancelDirtyCloseButton = document.querySelector("#cancelDirtyCloseButton");
const discardDirtyCloseButton = document.querySelector("#discardDirtyCloseButton");
const dirtyCloseName = document.querySelector("#dirtyCloseName");
const dirtyCloseDetail = document.querySelector("#dirtyCloseDetail");
const externalChangePanel = document.querySelector("#externalChangePanel");
const externalChangeTitle = document.querySelector("#externalChangeTitle");
const externalChangeMessage = document.querySelector("#externalChangeMessage");
const closeExternalChangeButton = document.querySelector("#closeExternalChangeButton");
const keepExternalChangeButton = document.querySelector("#keepExternalChangeButton");
const compareExternalChangeButton = document.querySelector("#compareExternalChangeButton");
const saveAsExternalChangeButton = document.querySelector("#saveAsExternalChangeButton");
const overwriteExternalChangeButton = document.querySelector("#overwriteExternalChangeButton");
const reloadExternalChangeButton = document.querySelector("#reloadExternalChangeButton");
const transposeConfirmPanel = document.querySelector("#transposeConfirmPanel");
const closeTransposeConfirmButton = document.querySelector("#closeTransposeConfirmButton");
const cancelTransposeConfirmButton = document.querySelector("#cancelTransposeConfirmButton");
const confirmTransposeButton = document.querySelector("#confirmTransposeButton");
const transposeConfirmSummary = document.querySelector("#transposeConfirmSummary");
const transposeConfirmDetail = document.querySelector("#transposeConfirmDetail");
const transposeConfirmWarning = document.querySelector("#transposeConfirmWarning");
const splitConfirmPanel = document.querySelector("#splitConfirmPanel");
const closeSplitConfirmButton = document.querySelector("#closeSplitConfirmButton");
const cancelSplitConfirmButton = document.querySelector("#cancelSplitConfirmButton");
const confirmSplitConfirmButton = document.querySelector("#confirmSplitConfirmButton");
const splitConfirmSummary = document.querySelector("#splitConfirmSummary");
const splitConfirmDetail = document.querySelector("#splitConfirmDetail");
const splitConfirmWarning = document.querySelector("#splitConfirmWarning");
const cellValueDialog = document.querySelector("#cellValueDialog");
const closeCellValueDialogButton = document.querySelector("#closeCellValueDialogButton");
const cellValueDialogInput = document.querySelector("#cellValueDialogInput");
const cellValueDialogStats = document.querySelector("#cellValueDialogStats");
const revertCellValueDialogButton = document.querySelector("#revertCellValueDialogButton");
const applyCellValueDialogButton = document.querySelector("#applyCellValueDialogButton");
const gridContextMenu = document.querySelector("#gridContextMenu");
const conditionPanel = document.querySelector("#conditionPanel");
const conditionColumn = document.querySelector("#conditionColumn");
const conditionOperator = document.querySelector("#conditionOperator");
const conditionValue = document.querySelector("#conditionValue");
const conditionPreviewText = document.querySelector("#conditionPreviewText");
const conditionTemplateSelect = document.querySelector("#conditionTemplateSelect");
const useConditionTemplateButton = document.querySelector("#useConditionTemplateButton");
const conditionShortcutStrip = document.querySelector("#conditionShortcutStrip");
const conditionTreeActionSelect = document.querySelector("#conditionTreeActionSelect");
const runConditionTreeActionButton = document.querySelector("#runConditionTreeActionButton");
const balanceConditionGroupsButton = document.querySelector("#balanceConditionGroupsButton");
const clearConditionGroupsButton = document.querySelector("#clearConditionGroupsButton");
const conditionPrimaryOpenGroup = document.querySelector("#conditionPrimaryOpenGroup");
const conditionPrimaryCloseGroup = document.querySelector("#conditionPrimaryCloseGroup");
const conditionRows = document.querySelector("#conditionRows");
const closeConditionButton = document.querySelector("#closeConditionButton");
const addConditionButton = document.querySelector("#addConditionButton");
const groupAllConditionsButton = document.querySelector("#groupAllConditionsButton");
const conditionAllAndButton = document.querySelector("#conditionAllAndButton");
const conditionAllOrButton = document.querySelector("#conditionAllOrButton");
const previewConditionButton = document.querySelector("#previewConditionButton");
const applyConditionButton = document.querySelector("#applyConditionButton");
const clearConditionButton = document.querySelector("#clearConditionButton");
const columnMenu = document.querySelector("#columnMenu");
const columnMenuTitle = document.querySelector("#columnMenuTitle");
const columnSortMode = document.querySelector("#columnSortMode");
const columnSortAsc = document.querySelector("#columnSortAsc");
const columnSortDesc = document.querySelector("#columnSortDesc");
const columnSortLengthAsc = document.querySelector("#columnSortLengthAsc");
const columnSortLengthDesc = document.querySelector("#columnSortLengthDesc");
const columnAddSortAsc = document.querySelector("#columnAddSortAsc");
const columnAddSortDesc = document.querySelector("#columnAddSortDesc");
const columnStableSortToggle = document.querySelector("#columnStableSortToggle");
const columnFilterValue = document.querySelector("#columnFilterValue");
const columnFilterBlank = document.querySelector("#columnFilterBlank");
const columnFilterFilled = document.querySelector("#columnFilterFilled");
const columnTransformMode = document.querySelector("#columnTransformMode");
const columnTransformApply = document.querySelector("#columnTransformApply");
const columnMenuValues = document.querySelector("#columnMenuValues");
const columnApplyValues = document.querySelector("#columnApplyValues");
const largeValuesControls = document.querySelector("#largeValuesControls");
const largeValuesQuery = document.querySelector("#largeValuesQuery");
const largeValuesAll = document.querySelector("#largeValuesAll");
const largeValuesAllLabel = document.querySelector("#largeValuesAllLabel");
const largeValuesStatus = document.querySelector("#largeValuesStatus");
const largeValuesCancel = document.querySelector("#largeValuesCancel");
const largeValuesPrevious = document.querySelector("#largeValuesPrevious");
const largeValuesNext = document.querySelector("#largeValuesNext");
const columnHide = document.querySelector("#columnHide");
const columnShowAll = document.querySelector("#columnShowAll");
const columnClearView = document.querySelector("#columnClearView");

let rowHeight = 28;
const headerHeight = cssPixelValue("--grid-header-height", 48);
let rowNumberWidth = 58;
const windowSize = 160;
const rowCacheLimit = 4096;
const minColumnWidth = 92;
const maxColumnWidth = 420;
const columnReorderDragThreshold = 8;
const rowReorderDragThreshold = 8;
const autoFitColumnWidthOnEdit = true;
const transposeConfirmThresholdCells = 50_000;
const transposeMaxCells = 1_000_000;
const recentFilesStorageKey = "opencsv-recent-files";
const recentFilesLimit = 8;
const commandHistoryStorageKey = "opencsv-command-history";
const commandHistoryLimit = 8;
const commandMacroStorageKey = "opencsv-command-macro-last";
const macroControlCommandIDs = new Set(["macro.startRecording", "macro.stopRecording", "macro.playLast", "macro.clearLast", "command.palette"]);
const defaultSQLQuery = "SELECT * FROM current LIMIT 25";
const defaultSQLPaneSize = 320;
const minSQLPaneSize = 180;
const maxSQLPaneSize = 560;
const sqlResultFormats = ["csv", "tsv", "markdown", "json", "html", "sql", "latex", "raw"];
const sqlResultFormatLabels = {
  csv: "CSV",
  tsv: "TSV",
  markdown: "Markdown",
  json: "JSON",
  html: "HTML",
  sql: "SQL",
  latex: "LaTeX",
  raw: "Raw",
};
const copyRowFormatCommands = new Map([
  ["edit.copyRowCsv", "csv"],
  ["edit.copyRowMarkdown", "markdown"],
  ["edit.copyRowJson", "json"],
  ["edit.copyRowHtml", "html"],
  ["edit.copyRowSql", "sql"],
  ["edit.copyRowLatex", "latex"],
  ["edit.copyRowRaw", "raw"],
]);
const copyColumnFormatCommands = new Map([
  ["edit.copyColumnCsv", "csv"],
  ["edit.copyColumnMarkdown", "markdown"],
  ["edit.copyColumnJson", "json"],
  ["edit.copyColumnHtml", "html"],
  ["edit.copyColumnSql", "sql"],
  ["edit.copyColumnLatex", "latex"],
  ["edit.copyColumnRaw", "raw"],
]);
const sqlResultFormatExtensions = {
  csv: "csv",
  tsv: "tsv",
  markdown: "md",
  json: "json",
  html: "html",
  sql: "sql",
  latex: "tex",
  raw: "txt",
};
const sqlResultFormatContentTypes = {
  csv: "text/csv;charset=utf-8",
  tsv: "text/tab-separated-values;charset=utf-8",
  markdown: "text/markdown;charset=utf-8",
  json: "application/json;charset=utf-8",
  html: "text/html;charset=utf-8",
  sql: "application/sql;charset=utf-8",
  latex: "application/x-latex;charset=utf-8",
  raw: "text/plain;charset=utf-8",
};
const sqlResultCommandFormats = {
  "sql.copyResultCsv": { action: "copy", format: "csv" },
  "sql.copyResultTsv": { action: "copy", format: "tsv" },
  "sql.copyResultMarkdown": { action: "copy", format: "markdown" },
  "sql.copyResultJson": { action: "copy", format: "json" },
  "sql.copyResultHtml": { action: "copy", format: "html" },
  "sql.copyResultSql": { action: "copy", format: "sql" },
  "sql.copyResultLatex": { action: "copy", format: "latex" },
  "sql.copyResultRaw": { action: "copy", format: "raw" },
  "sql.copySelectionCsv": { action: "copySelection", format: "csv" },
  "sql.copySelectionTsv": { action: "copySelection", format: "tsv" },
  "sql.copySelectionMarkdown": { action: "copySelection", format: "markdown" },
  "sql.copySelectionJson": { action: "copySelection", format: "json" },
  "sql.copySelectionHtml": { action: "copySelection", format: "html" },
  "sql.copySelectionSql": { action: "copySelection", format: "sql" },
  "sql.copySelectionLatex": { action: "copySelection", format: "latex" },
  "sql.copySelectionRaw": { action: "copySelection", format: "raw" },
  "sql.copyFullResultCsv": { action: "copyFullResult", format: "csv" },
  "sql.copyFullResultTsv": { action: "copyFullResult", format: "tsv" },
  "sql.copyFullResultMarkdown": { action: "copyFullResult", format: "markdown" },
  "sql.copyFullResultJson": { action: "copyFullResult", format: "json" },
  "sql.copyFullResultHtml": { action: "copyFullResult", format: "html" },
  "sql.copyFullResultSql": { action: "copyFullResult", format: "sql" },
  "sql.copyFullResultLatex": { action: "copyFullResult", format: "latex" },
  "sql.copyFullResultRaw": { action: "copyFullResult", format: "raw" },
  "sql.exportResultCsv": { action: "export", format: "csv" },
  "sql.exportResultTsv": { action: "export", format: "tsv" },
  "sql.exportResultMarkdown": { action: "export", format: "markdown" },
  "sql.exportResultJson": { action: "export", format: "json" },
  "sql.exportResultHtml": { action: "export", format: "html" },
  "sql.exportResultSql": { action: "export", format: "sql" },
  "sql.exportResultLatex": { action: "export", format: "latex" },
  "sql.exportResultRaw": { action: "export", format: "raw" },
};
const sqlResultContextCommandIDs = new Set([
  "sql.copyCell",
  "sql.copyRow",
  "sql.copyRowWithHeaders",
  "sql.copyColumn",
  "sql.copyColumnWithHeader",
  "sql.openResult",
  "sql.clearSelection",
]);
const sqlResultTargetCommandIDs = new Set([
  "sql.copyCell",
  "sql.copyRow",
  "sql.copyRowWithHeaders",
  "sql.copyColumn",
  "sql.copyColumnWithHeader",
]);
const sqlResultSelectionCommandIDs = new Set([
  "sql.copySelectionCsv",
  "sql.copySelectionTsv",
  "sql.copySelectionMarkdown",
  "sql.copySelectionJson",
  "sql.copySelectionHtml",
  "sql.copySelectionSql",
  "sql.copySelectionLatex",
  "sql.copySelectionRaw",
  "sql.clearSelection",
]);
const sqlResultCommandIDs = new Set([...Object.keys(sqlResultCommandFormats), ...sqlResultContextCommandIDs]);
const findPageSize = 100;
const profileSchemaStorageKey = "opencsv-profile-schema";
const profileSchemasStorageKey = "opencsv-profile-schemas";
const profileSchemasExportKind = "opencsv-profile-schemas";
const profileSchemasLimit = 24;
const defaultProfileSchemaText = `{
  "columns": [
    { "name": "id", "required": true, "type": "integer", "unique": true }
  ]
}`;
const localeStorageKey = "opencsv-locale";
const defaultLocale = "en";
const supportedLocales = [
  { code: "en", label: "English" },
  { code: "ja", label: "Japanese - 日本語" },
  { code: "fr", label: "French - Français" },
  { code: "es", label: "Spanish - Español" },
  { code: "it", label: "Italian - Italiano" },
  { code: "zh-cn", label: "Simplified Chinese - 简体中文" },
  { code: "pt", label: "Portuguese - Português" },
  { code: "ru", label: "Russian - Русский" },
  { code: "de", label: "German - Deutsch" },
  { code: "ko", label: "Korean - 한국어" },
];
const localeCatalog = Object.create(null);
for (const entry of initialLocaleEntries) {
  if (entry) localeCatalog[entry[0]] = entry[1];
}
const localeLoadPromises = new Map();
const statusReadyLabels = new Set(["Ready", "準備完了", "Prêt", "Listo", "Pronto", "就绪", "Готово", "Bereit", "준비됨"]);
function ensureLocaleLoaded(code) {
  const target = normalizeLocalePreference(code);
  if (localeCatalog[target]) return Promise.resolve(localeCatalog[target]);
  let pending = localeLoadPromises.get(target);
  if (!pending) {
    pending = import(`./locales/${target}.js`)
      .then((mod) => {
        localeCatalog[target] = mod.default || {};
        return localeCatalog[target];
      })
      .catch(() => {
        localeCatalog[target] = localeCatalog[target] || {};
        return localeCatalog[target];
      });
    localeLoadPromises.set(target, pending);
  }
  return pending;
}
const customShortcutsStorageKey = "opencsv-custom-shortcuts";
const shortcutExportKind = "opencsv-shortcuts";
const shortcutContextOptions = [
  { id: "", label: "Always", key: "shortcut.always" },
  { id: "document", label: "Document", key: "shortcut.context.document" },
  { id: "grid", label: "Grid", key: "shortcut.context.grid" },
  { id: "sql", label: "SQL", key: "shortcut.context.sql" },
  { id: "profile", label: "Profile", key: "shortcut.context.profile" },
  { id: "settings", label: "Settings", key: "shortcut.context.settings" },
  { id: "diff", label: "Diff", key: "shortcut.context.diff" },
  { id: "typing", label: "Typing", key: "shortcut.context.typing" },
];
const shortcutContextAtoms = new Set(shortcutContextOptions.map((option) => option.id).filter(Boolean));
const shortcutViewContexts = new Set(["grid", "sql", "profile", "settings", "diff"]);
const shortcutPresets = [
  { id: "default", name: "Default", key: "shortcut.preset.default", shortcuts: {} },
  {
    id: "analysis",
    name: "Analysis",
    key: "shortcut.preset.analysis",
    shortcuts: {
      "diff.open": "Shift+Alt+O",
      "selection.copyAggregate": "Shift+Alt+K",
      "table.transpose": "Shift+Alt+E",
      "view.profile": "Shift+Alt+P",
      "view.sql": "Shift+Alt+Q",
    },
  },
  {
    id: "editing",
    name: "Editing",
    key: "shortcut.preset.editing",
    shortcuts: {
      "file.toggleReadOnly": "Shift+Alt+Y",
      "format.applyQuotePolicy": "Shift+Alt+Q",
      "format.toggleCellQuote": "Shift+Alt+P",
      "text.fullWidth": "Shift+Alt+N",
      "text.halfWidth": "Shift+Alt+Z",
    },
  },
];
const sqlHistoryStorageKey = "opencsv-sql-history";
const sqlHistoryLimit = 8;
const savedFiltersStorageKey = "opencsv-saved-filters";
const savedFiltersLimit = 12;
const recentFiltersStorageKey = "opencsv-recent-filters";
const filterHistoryLimitStorageKey = "opencsv-filter-history-limit";
const defaultFilterHistoryLimit = 8;
const filterHistoryLimitOptions = [0, 5, 8, 12, 20];
const savedSortsStorageKey = "opencsv-saved-sorts";
const savedSortsLimit = 12;
const savedViewsExportKind = "opencsv-saved-views";
const formatPresetsStorageKey = "opencsv-format-presets";
const formatPresetsLimit = 12;
const formatPresetExportKind = "opencsv-format-presets";
const quoteRulesExportKind = "opencsv-quote-rules";
const editorAppearanceStorageKey = "opencsv-editor-appearance";
const scrollPositionsStorageKey = "opencsv-scroll-positions";
const scrollPositionsLimit = 32;
const windowGeometryStorageKey = "opencsv-window-geometry";
const windowGeometrySaveDelay = 200;
const hiddenColumnsStorageKey = "opencsv-hidden-columns";
const hiddenColumnsLimit = 64;
const editorGroupLayoutStorageKey = "opencsv-editor-group-layout";
const dirtyDraftsStorageKey = "opencsv-dirty-drafts";
const dirtyDraftsLimit = 5;
const dirtyDraftMaxBytes = 10_000_000;
const cellSeparatorStorageKey = "opencsv-cell-separator";
const defaultCellSeparatorToken = "space";
const autoRefreshStorageKey = "opencsv-auto-refresh-mode";
const defaultAutoRefreshMode = "clean";
const autoRefreshModes = ["clean", "notify"];
const updateCheckStorageKey = "opencsv-update-check-mode";
const updateCheckResultStorageKey = "opencsv-update-check-result";
const defaultUpdateCheckMode = "manual";
const updateCheckModes = ["automatic", "manual", "off"];
const blockedLinkProtocols = new Set(["javascript:", "data:", "vbscript:", "blob:", "about:"]);
const trustedLinkProtocols = new Set(["http:", "https:", "mailto:", "file:"]);
const customLinkProtocolsStorageKey = "opencsv-custom-link-protocols";
const confirmedCustomLinkProtocolsStorageKey = "opencsv-confirmed-custom-link-protocols";
const defaultCustomLinkProtocols = ["obsidian", "vscode"];
const themeStorageKey = "opencsv-theme";
const mergeSheetsStorageKey = "opencsv-merge-matching-sheets";
const defaultThemePreference = "system";
const themePreferences = ["light", "dark", "high-contrast", "system"];
const formatRuleSampleBytes = 65536;
const editorFontFamilies = {
  mono: 'ui-monospace, "SFMono-Regular", Menlo, Consolas, "Liberation Mono", monospace',
  sans: 'Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
  serif: 'Georgia, "Times New Roman", Times, serif',
};
const defaultEditorAppearance = {
  gridFont: "mono",
  gridSize: 13,
  gridRowHeight: 24,
  editorFont: "mono",
  editorSize: 13,
};
const aggregateRowCommandMetrics = new Map([
  ["selection.insertSumRow", "sum"],
  ["selection.insertAverageRow", "avg"],
  ["selection.insertMinRow", "min"],
  ["selection.insertMaxRow", "max"],
  ["selection.insertCountRow", "count"],
]);
const aggregateScanCellLimit = 5000;
const quoteRuleListRenderLimit = 500;
const columnTextTransformSpecs = [
  { id: "text.column.trim", mode: "trim", label: "Trim Column" },
  { id: "text.column.uppercase", mode: "upper", label: "Uppercase Column" },
  { id: "text.column.lowercase", mode: "lower", label: "Lowercase Column" },
  { id: "text.column.snakeCase", mode: "snake", label: "Snake Case Column" },
  { id: "text.column.kebabCase", mode: "kebab", label: "Kebab Case Column" },
  { id: "text.column.camelCase", mode: "camel", label: "Camel Case Column" },
  { id: "text.column.pascalCase", mode: "pascal", label: "Pascal Case Column" },
  { id: "text.column.titleCase", mode: "title", label: "Title Case Column" },
  { id: "text.column.fullWidth", mode: "wide", label: "Full Width Column" },
  { id: "text.column.halfWidth", mode: "narrow", label: "Half Width Column" },
  { id: "text.column.normalizeNFC", mode: "nfc", label: "Normalize Column NFC" },
  { id: "text.column.normalizeNFD", mode: "nfd", label: "Normalize Column NFD" },
  { id: "text.column.normalizeNFKC", mode: "nfkc", label: "Normalize Column NFKC" },
  { id: "text.column.normalizeNFKD", mode: "nfkd", label: "Normalize Column NFKD" },
];
const columnTextTransformCommands = new Map(columnTextTransformSpecs.map((spec) => [spec.id, spec]));
const columnTextTransformCommandByMode = new Map(columnTextTransformSpecs.map((spec) => [spec.mode, spec.id]));
const columnSortCommands = new Map([
  ["column.sortAscending", { descending: false, append: false, mode: "" }],
  ["column.sortDescending", { descending: true, append: false, mode: "" }],
  ["column.sortLengthAscending", { descending: false, append: false, mode: "length" }],
  ["column.sortLengthDescending", { descending: true, append: false, mode: "length" }],
  ["column.addSortAscending", { descending: false, append: true, mode: "" }],
  ["column.addSortDescending", { descending: true, append: true, mode: "" }],
]);
const columnFilterCommands = new Map([
  ["column.filterBySelectedValue", { kind: "value" }],
  ["column.filterBlanks", { kind: "blank" }],
  ["column.filterNonBlanks", { kind: "nonblank" }],
]);

let totalRows = 0;
let sourceRowCount = 0;
let aggregateRows = [];
let columns = [];
let allColumns = [];
let hiddenSourceColumns = new Set();

let scrollX = 0;
let scrollY = 0;
let wheelRemainderY = 0;
let scrollPositionSaveTimer = 0;
let windowGeometrySaveTimer = 0;
let restoredWindowGeometry = loadWindowGeometry();
let selected = { row: 0, col: 0 };
let selectionAnchor = { row: 0, col: 0 };
let smartSelectionRanges = [];
let draggingSelection = false;
let dragSelectionMode = "cell";
let smartSelectionGesture = "";
let smartSelectionGestureBaseRanges = [];
let pendingColumnReorder = null;
let pendingRowReorder = null;
let draggingFillHandle = false;
let hoverFillHandle = false;
let fillDragSourceRange = null;
let fillDragDirection = "";
let hoverURL = "";
let hoverResizeColumn = -1;
let resizingColumn = -1;
let resizeStartClientX = 0;
let resizeStartWidth = 0;
let editing = false;
let editorCompositionActive = false;
let structureClipboard = null;
let documentId = "";
let documentActivationVersion = 0;
let documentActivationTarget = "";
let largeRead = null;
let largeView = null;
let largeViewError = "";
let largeReadTimer = 0;
let largeReadController = null;
let largeReadEpoch = 0;
let largeReadControl = null;
let largeCopyController = null;
let largeClipboardVersion = 0;
let largeReadNote = "";
let largeReadRangeNote = null;
let activeFileEntry = null;
let openFileTabs = [];
let openTabVisibilitySequence = 0;
let metadata = null;
let rows = new Map();
let rowSource = new Map();
let windowStart = 0;
let windowEnd = 0;
let windowAvailableRows = 0;
let loadingWindow = false;
let windowLoadPromise = Promise.resolve();
let windowGeneration = 0;
let windowRequestController = null;
let dirty = false;
let dirtyDraftSaveTimer = 0;
let dirtyDraftSaveInFlight = false;
let dirtyDraftCache = [];
let dirtyDraftStoreReady;
const dirtyDraftPending = new Map();
const dirtyDraftVersions = new Map();
let dataStartRow = 0;
let viewMapped = false;
let sortDescending = false;
let sortKeys = [];
let sortReplayKeys = [];
let sortStable = true;
let sortViewUndoStack = [];
let sortViewRedoStack = [];
let commandsById = new Map();
let viewMode = "grid";
let editorGroupLayout = loadEditorGroupLayout();
let editorGroupsSplit = editorGroupLayout.split;
let editorGroupOrientation = editorGroupLayout.orientation;
let activeEditorGroup = editorGroupLayout.activeGroup;
let currentEditorTabGroup = editorGroupLayout.currentTabGroup;
let editorGroupActiveTabs = { primary: "", secondary: "" };
let pendingEditorTabDrag = null;
let profileData = null;
let lastSQLResult = null;
let sqlResultSelectionAnchor = null;
let sqlResultSelectionRange = null;
let sqlResultContextTarget = null;
let profileLoading = false;
let activeProfileController = null;
let profileProgressTimer = 0;
let profileProgressStartedAt = 0;
let profileProgressEventCount = 0;
let profileSchemaVisible = false;
let profileSchemaText = localStorage.getItem(profileSchemaStorageKey) || "";
let savedProfileSchemasState = loadSavedProfileSchemas();
let editingProfileRuleIndex = -1;
let activeProfileRuleIndex = -1;
let paletteOpen = false;
let paletteItems = [];
let paletteIndex = 0;
let customShortcuts = new Map();
let shortcutEditorOpen = false;
let recordingShortcutID = "";
let pendingShortcutConflict = null;
let macroRecording = false;
let macroPlaybackActive = false;
let macroDraftCommands = [];
let lastCommandMacro = loadLastCommandMacro();
let conditionBuilderOpen = false;
let conditionExtraRows = [];
let activeConditionRowIndex = -1;
let columnMenuColumn = -1;
let largeColumnValues = null;
let readOnly = false;
let externalFileChanged = false;
let externalChangePanelDismissed = false;
let fileStatusTimer = 0;
let pendingWholeTranspose = null;
let pendingSplitTool = null;
let pendingDirtyCloseTab = null;
let customLinkProtocols = loadCustomLinkProtocols();
let confirmedCustomLinkProtocols = loadConfirmedCustomLinkProtocols();
let pendingLinkConfirmation = null;
let cellValueInputDirty = false;
let cellValueInputKey = "";
let cellValueExpanded = false;
let cellValueDialogOpen = false;
let cellSeparatorToken = normalizeCellSeparatorToken(localStorage.getItem(cellSeparatorStorageKey));
let findCaseSensitive = false;
let findWholeCell = false;
let findRegex = false;
let findInSelection = false;
let findState = emptyFindState();
let activeFindController = null;
let findPreviewController = null;
let searchViewVersion = 0;
let findProgressTimer = 0;
let findProgressStartedAt = 0;
let findProgressQuery = "";
let activeSQLController = null;
let sqlProgressTimer = 0;
let sqlProgressStartedAt = 0;
let sqlProgressEventCount = 0;
let activeFilter = null;
let includeHeadersInSelection = false;
let activeAggregateMetric = "sum";
let aggregateStatsCacheKey = "";
let aggregateStatsCache = null;
let diffRows = [];
let activeDiffIndex = -1;
let lastDiffResult = null;
let quotePolicyDraftDirty = false;
let delimiterDraftDirty = false;
let encodingDraftDirty = false;
let lineEndingDraftDirty = false;
const themeMediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
let localePreference = normalizeLocalePreference(localStorage.getItem(localeStorageKey));
let themePreference = normalizeThemePreference(localStorage.getItem(themeStorageKey));
let mergeMatchingSheets = localStorage.getItem(mergeSheetsStorageKey) !== "false";
let workbookViewBusy = false;
let autoRefreshMode = normalizeAutoRefreshMode(localStorage.getItem(autoRefreshStorageKey));
let updateCheckMode = normalizeUpdateCheckMode(localStorage.getItem(updateCheckStorageKey));
let updateCheckState = loadUpdateCheckState();
let filterHistoryLimit = normalizeFilterHistoryLimit(localStorage.getItem(filterHistoryLimitStorageKey));
let themeColors = {};
let editorAppearance = loadEditorAppearance();

initializeTheme();
setLocalePreference(localePreference, false);
setAutoRefreshMode(autoRefreshMode, false);
setUpdateCheckMode(updateCheckMode, false);
applyEditorAppearance(editorAppearance, false);
setCellSeparatorToken(cellSeparatorToken, false);
document.body.dataset.editorGroupLayoutRestored = editorGroupLayoutSignature(editorGroupLayout);
syncProfileSchemaControls();
syncAppTitle();
syncWindowGeometryDataset();

function resize() {
  queueWindowGeometrySave();
  draw();
  clampColumnMenu();
}

function syncCanvasSize() {
  const rect = gridFrame.getBoundingClientRect();
  const scale = window.devicePixelRatio || 1;
  const width = Math.max(1, rect.width);
  const height = Math.max(1, rect.height);
  syncCanvasCSSSize(canvas, width, height);
  resizeCanvasBackingStore(canvas, width, height, scale);
  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  syncCanvasCSSSize(headerCanvas, width, headerHeight);
  resizeCanvasBackingStore(headerCanvas, width, headerHeight, scale);
  headerCtx.setTransform(scale, 0, 0, scale, 0, 0);
  return { width, height };
}

function syncCanvasCSSSize(target, width, height) {
  const cssWidth = `${Math.round(width)}px`;
  const cssHeight = `${Math.round(height)}px`;
  if (target.style.width !== cssWidth) target.style.width = cssWidth;
  if (target.style.height !== cssHeight) target.style.height = cssHeight;
}

function resizeCanvasBackingStore(target, width, height, scale) {
  const pixelWidth = Math.max(1, Math.round(width * scale));
  const pixelHeight = Math.max(1, Math.round(height * scale));
  if (target.width !== pixelWidth) target.width = pixelWidth;
  if (target.height !== pixelHeight) target.height = pixelHeight;
}

function maxVerticalScroll() {
  if (totalRows <= 0) return 0;
  const viewportRowsHeight = Math.max(0, canvas.clientHeight - headerHeight - (maxHorizontalScroll() > 0 ? 12 : 0));
  const fullVisibleRows = Math.max(1, Math.floor(viewportRowsHeight / rowHeight));
  return Math.max(0, totalRows - fullVisibleRows) * rowHeight;
}

function maxHorizontalScroll() {
  const totalWidth = columns.reduce((sum, column) => sum + column.width, 0);
  const scrollbarWidth = totalRows * rowHeight > canvas.clientHeight - headerHeight ? 12 : 0;
  return Math.max(0, totalWidth - canvas.clientWidth + rowNumberWidth + scrollbarWidth);
}

function revealSelectedColumn() {
  const column = columns[selected.col];
  if (!column) return;
  const left = columns.slice(0, selected.col).reduce((sum, item) => sum + item.width, 0);
  const scrollbarWidth = totalRows * rowHeight > canvas.clientHeight - headerHeight ? 12 : 0;
  const viewportWidth = Math.max(1, canvas.clientWidth - rowNumberWidth - scrollbarWidth);
  const right = left + Math.min(column.width, viewportWidth);
  if (left < scrollX) scrollX = left;
  else if (right > scrollX + viewportWidth) scrollX = right - viewportWidth;
  scrollX = Math.max(0, Math.min(maxHorizontalScroll(), scrollX));
}

function scrollPositionKey() {
  const path = metadata?.path || activeFileEntry?.detail || "";
  return path && path !== "temporary upload" ? path : "";
}

function scrollPositionEntry() {
  const path = scrollPositionKey();
  if (!documentId || !path) return null;
  return {
    path,
    scrollX: Math.max(0, Math.round(scrollX)),
    scrollY: Math.max(0, Math.round(scrollY)),
    updatedAt: Date.now(),
  };
}

function scrollPositions() {
  try {
    const parsed = JSON.parse(localStorage.getItem(scrollPositionsStorageKey) || "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch (error) {
    return [];
  }
}

function saveScrollPositionEntry(entry) {
  if (!entry) return;
  const next = [
    entry,
    ...scrollPositions().filter((item) => item?.path && item.path !== entry.path),
  ].slice(0, scrollPositionsLimit);
  localStorage.setItem(scrollPositionsStorageKey, JSON.stringify(next));
}

function updateScrollPositionDataset() {
  if (!documentId) {
    delete document.body.dataset.scrollPosition;
    delete document.body.dataset.scrollPositionKey;
    return;
  }
  const key = scrollPositionKey();
  document.body.dataset.scrollPosition = `${Math.round(scrollX)}:${Math.round(scrollY)}`;
  document.body.dataset.scrollPositionKey = key;
}

function queueScrollPositionSave() {
  updateScrollPositionDataset();
  const entry = scrollPositionEntry();
  if (!entry) return;
  if (scrollPositionSaveTimer) window.clearTimeout(scrollPositionSaveTimer);
  scrollPositionSaveTimer = window.setTimeout(() => {
    scrollPositionSaveTimer = 0;
    saveScrollPositionEntry(entry);
  }, 200);
}

function saveCurrentScrollPosition() {
  if (scrollPositionSaveTimer) {
    window.clearTimeout(scrollPositionSaveTimer);
    scrollPositionSaveTimer = 0;
  }
  saveScrollPositionEntry(scrollPositionEntry());
}

function normalizeWindowGeometry(value) {
  if (!value || typeof value !== "object") return null;
  const width = Math.round(Number(value.width));
  const height = Math.round(Number(value.height));
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  const x = Math.round(Number(value.x));
  const y = Math.round(Number(value.y));
  return {
    width,
    height,
    x: Number.isFinite(x) ? x : 0,
    y: Number.isFinite(y) ? y : 0,
    maximized: Boolean(value.maximized),
    updatedAt: Math.max(0, Math.round(Number(value.updatedAt)) || 0),
  };
}

function loadWindowGeometry() {
  try {
    return normalizeWindowGeometry(JSON.parse(localStorage.getItem(windowGeometryStorageKey) || "null"));
  } catch {
    return null;
  }
}

function currentWindowGeometry() {
  const width = Math.max(1, Math.round(window.outerWidth || window.innerWidth || document.documentElement.clientWidth || 1));
  const height = Math.max(1, Math.round(window.outerHeight || window.innerHeight || document.documentElement.clientHeight || 1));
  const x = Math.round(Number.isFinite(window.screenX) ? window.screenX : window.screenLeft || 0);
  const y = Math.round(Number.isFinite(window.screenY) ? window.screenY : window.screenTop || 0);
  const availableWidth = Math.round(window.screen?.availWidth || 0);
  const availableHeight = Math.round(window.screen?.availHeight || 0);
  const maximized = availableWidth > 0 && availableHeight > 0
    && Math.abs(width - availableWidth) <= 12
    && Math.abs(height - availableHeight) <= 96;
  return { width, height, x, y, maximized, updatedAt: Date.now() };
}

function windowGeometrySignature(entry) {
  const geometry = normalizeWindowGeometry(entry);
  if (!geometry) return "";
  return `${geometry.width}x${geometry.height}+${geometry.x}+${geometry.y}:${geometry.maximized ? "max" : "normal"}`;
}

function syncWindowGeometryDataset(current = currentWindowGeometry()) {
  document.body.dataset.windowGeometry = windowGeometrySignature(current);
  document.body.dataset.windowGeometryRestored = windowGeometrySignature(restoredWindowGeometry);
  document.body.dataset.windowGeometryMaximized = String(Boolean(current?.maximized));
  document.body.dataset.windowGeometryUpdatedAt = String(Math.max(0, Math.round(Number(current?.updatedAt)) || 0));
}

function saveWindowGeometryNow() {
  if (windowGeometrySaveTimer) {
    window.clearTimeout(windowGeometrySaveTimer);
    windowGeometrySaveTimer = 0;
  }
  const entry = currentWindowGeometry();
  try {
    localStorage.setItem(windowGeometryStorageKey, JSON.stringify(entry));
    document.body.dataset.windowGeometrySaved = windowGeometrySignature(entry);
  } catch {
    status.textContent = t("window.status.geometrySaveFailed");
  }
  syncWindowGeometryDataset(entry);
}

function queueWindowGeometrySave() {
  syncWindowGeometryDataset();
  if (windowGeometrySaveTimer) window.clearTimeout(windowGeometrySaveTimer);
  windowGeometrySaveTimer = window.setTimeout(saveWindowGeometryNow, windowGeometrySaveDelay);
}

function restoreScrollPosition() {
  const key = scrollPositionKey();
  if (!documentId || !key) {
    delete document.body.dataset.scrollPositionRestored;
    updateScrollPositionDataset();
    return false;
  }
  const entry = scrollPositions().find((item) => item?.path === key);
  if (!entry) {
    delete document.body.dataset.scrollPositionRestored;
    updateScrollPositionDataset();
    return false;
  }
  scrollX = Math.max(0, Math.min(maxHorizontalScroll(), Number(entry.scrollX) || 0));
  scrollY = Math.max(0, Math.min(maxVerticalScroll(), Number(entry.scrollY) || 0));
  wheelRemainderY = 0;
  document.body.dataset.scrollPositionRestored = `${Math.round(scrollX)}:${Math.round(scrollY)}`;
  updateScrollPositionDataset();
  return true;
}

function hiddenColumnsKey() {
  const path = metadata?.path || activeFileEntry?.detail || "";
  return path && path !== "temporary upload" ? path : "";
}

function hiddenColumnStates() {
  try {
    const parsed = JSON.parse(localStorage.getItem(hiddenColumnsStorageKey) || "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch (error) {
    return [];
  }
}

function normalizedHiddenColumnList(columnsList) {
  const sourceColumns = new Set(allColumns.map((column) => column.sourceCol));
  const seen = new Set();
  const result = [];
  for (const value of columnsList ?? []) {
    const sourceCol = Number(value);
    if (!Number.isInteger(sourceCol) || sourceCol < 0 || !sourceColumns.has(sourceCol) || seen.has(sourceCol)) {
      continue;
    }
    seen.add(sourceCol);
    result.push(sourceCol);
  }
  result.sort((a, b) => a - b);
  return result.length >= allColumns.length ? [] : result;
}

function restoreHiddenColumnsState() {
  const key = hiddenColumnsKey();
  if (!documentId || !key) {
    delete document.body.dataset.hiddenColumnsRestored;
    return new Set();
  }
  const entry = hiddenColumnStates().find((item) => item?.path === key);
  const columnsList = normalizedHiddenColumnList(entry?.columns);
  if (!columnsList.length) {
    delete document.body.dataset.hiddenColumnsRestored;
    return new Set();
  }
  document.body.dataset.hiddenColumnsRestored = columnsList.join(",");
  return new Set(columnsList);
}

function saveHiddenColumnsState() {
  const key = hiddenColumnsKey();
  if (!documentId || !key) return;
  const columnsList = normalizedHiddenColumnList(Array.from(hiddenSourceColumns));
  const rest = hiddenColumnStates().filter((item) => item?.path && item.path !== key);
  const next = columnsList.length
    ? [{ path: key, columns: columnsList, updatedAt: Date.now() }, ...rest].slice(0, hiddenColumnsLimit)
    : rest.slice(0, hiddenColumnsLimit);
  localStorage.setItem(hiddenColumnsStorageKey, JSON.stringify(next));
  delete document.body.dataset.hiddenColumnsRestored;
  document.body.dataset.hiddenColumnsPersisted = columnsList.join(",");
  document.body.dataset.hiddenColumnsKey = key;
}

function applyVerticalWheelDelta(deltaY) {
  const maxY = maxVerticalScroll();
  if (maxY === 0) {
    scrollY = 0;
    wheelRemainderY = 0;
    return;
  }

  wheelRemainderY += deltaY;
  const rowDelta = Math.trunc(wheelRemainderY / rowHeight);
  if (rowDelta === 0) return;

  scrollY = Math.max(0, Math.min(maxY, scrollY + rowDelta * rowHeight));
  wheelRemainderY -= rowDelta * rowHeight;
  if (scrollY === 0 || scrollY === maxY) {
    wheelRemainderY = 0;
  }
}

function initializeTheme() {
  applyTheme(themePreference, false);
  themeMediaQuery.addEventListener("change", () => {
    if (themePreference === "system") applyTheme("system", false);
  });
}

function normalizeLocalePreference(value) {
  return supportedLocales.some((locale) => locale.code === value) ? value : defaultLocale;
}

function localeLanguageTag(value = localePreference) {
  return value === "zh-cn" ? "zh-CN" : value;
}

function localeLabel(value = localePreference) {
  return supportedLocales.find((locale) => locale.code === value)?.label || supportedLocales[0].label;
}

function t(key) {
  return localeCatalog[localePreference]?.[key] || localeCatalog[defaultLocale]?.[key] || key;
}

function tf(key, values = {}) {
  return t(key).replace(/\{\{(\w+)\}\}/g, (_match, name) => values[name] ?? "");
}

function translationOrEmpty(key) {
  const value = t(key);
  return value === key ? "" : value;
}

function localizedCommandTitle(command) {
  if (!command) return "";
  return translationOrEmpty(`command.${command.id}.title`) || command.title || command.id || "";
}

function localizedCommandDescription(command) {
  if (!command) return "";
  return translationOrEmpty(`command.${command.id}.description`) || command.description || "";
}

function localizedCommandLabel(commandID, fallback = commandID) {
  const command = commandsById.get(commandID);
  return command ? localizedCommandTitle(command) : fallback;
}

function localizedCommandStatus(key, values = {}) {
  return tf(`command.status.${key}`, values);
}

function localizedTransformStatus(key, label, values = {}) {
  return tf(`text.status.${key}`, { label, ...values });
}

function localizedSelectionStatus(key, values = {}) {
  return tf(`selection.status.${key}`, values);
}

function localizedEditStatus(key, values = {}) {
  return tf(`edit.status.${key}`, values);
}

function localizedEditAction(commandID, fallback) {
  return localizedCommandLabel(commandID, fallback);
}

function localizedEditUnit(kind, count) {
  return tf(count === 1 ? `edit.${kind}` : `edit.${kind}s`, { count: formatCount(count) });
}

function localizedEditKind(kind) {
  return t(`edit.${kind}`).replace("{{count}} ", "").trim() || kind;
}

function localizedEditRunning(action) {
  return localizedEditStatus("running", { action });
}

function localizedEditFailed(action, message) {
  return localizedEditStatus("failed", { action, message });
}

function localizedCellStatus(key, values = {}) {
  return tf(`cell.status.${key}`, values);
}

function localizedCellAction(commandID, fallback) {
  return localizedCommandLabel(commandID, fallback);
}

function localizedCellRunning(action) {
  return localizedCellStatus("running", { action });
}

function localizedCellFailed(action, message) {
  return localizedCellStatus("failed", { action, message });
}

function localizedCellChanged(action, count) {
  return localizedCellStatus("changed", { action, count: formatCount(count) });
}

function localizedCellNoChange(action) {
  return localizedCellStatus("noChange", { action });
}

function localizedAggregateStatus(key, values = {}) {
  return tf(`aggregate.status.${key}`, values);
}

function localizedAggregateMetric(metric) {
  return translationOrEmpty(`aggregate.metric.${metric}`) || metric;
}

function localizedAggregateValue(aggregate) {
  return localizedAggregateStatus("value", { label: aggregate.label, value: aggregate.formatted });
}

function localizedCopyStatus(key, values = {}) {
  return tf(`copy.status.${key}`, values);
}

function localizedPasteStatus(key, values = {}) {
  return tf(`paste.status.${key}`, values);
}

function localizedCopyCellUnit(count) {
  return tf(count === 1 ? "copy.cell" : "copy.cells", { count: formatCount(count) });
}

function localizedCopyShape(rows, cols, cellCount) {
  if (rows && cols) {
    return localizedCopyStatus("shapeRowsColumns", {
      rows: localizedEditUnit("row", rows),
      columns: localizedEditUnit("column", cols),
    });
  }
  return localizedCopyStatus("shapeCells", { cells: localizedCopyCellUnit(cellCount) });
}

function localizedCopySliceLabel(kind, count, includeHeaders = false) {
  let key;
  if (kind === "row") {
    key = includeHeaders
      ? count === 1 ? "copy.slice.rowWithHeaders" : "copy.slice.rowsWithHeaders"
      : count === 1 ? "copy.slice.row" : "copy.slice.rows";
  } else {
    key = includeHeaders
      ? count === 1 ? "copy.slice.columnWithHeader" : "copy.slice.columnsWithHeaders"
      : count === 1 ? "copy.slice.column" : "copy.slice.columns";
  }
  return t(key);
}

function localizedExportStatus(key, values = {}) {
  return tf(`export.status.${key}`, values);
}

function localizedGridStatus(key, values = {}) {
  return tf(`grid.status.${key}`, values);
}

function localizedGridCanvas(key, values = {}) {
  return tf(`grid.canvas.${key}`, values);
}

function localizedGridColumnLabel(column, index) {
  return column?.name || tf("grid.columnFallbackNumber", { column: index + 1 });
}

function setLocalePreference(locale, persist = true) {
  localePreference = normalizeLocalePreference(locale);
  if (persist) {
    localStorage.setItem(localeStorageKey, localePreference);
  }
  if (!localeCatalog[localePreference]) {
    const requested = localePreference;
    ensureLocaleLoaded(requested).then(() => {
      if (localePreference === requested) {
        applyLocalePreferenceUI();
        if (viewMode === "settings") {
          renderSettingsPanel();
        }
        if (persist && status) {
          status.textContent = t("status.languageChanged");
        }
      }
    });
  }
  applyLocalePreferenceUI();
}

function applyLocalePreferenceUI() {
  document.documentElement.lang = localeLanguageTag();
  document.body.dataset.locale = localePreference;
  syncLocaleControls();
  if (commandsById.size) {
    applyCommandMetadata();
  } else {
    applyLocaleStrings();
  }
  if (paletteOpen) renderCommandPalette();
  if (shortcutEditorOpen) renderKeyboardShortcuts();
  renderMacroManager();
  if (lastDiffResult) renderDiffResult(lastDiffResult);
  if (lastSQLResult) renderSQLResult(lastSQLResult);
  if (profileData) renderProfile(profileData);
  syncProfileSchemaControls();
  renderSQLHistory();
  renderEditorGroups();
  syncStatusbarSurface();
  syncAppTitle();
  renderFileList();
  updateInspector();
  syncCellValueDialog();
  syncLargeReadUI();
  workbench.localize(localeLanguageTag());
}

function localePreferenceModified() {
  return localePreference !== defaultLocale;
}

function syncLocaleControls() {
  if (!localeSelect) return;
  localeSelect.value = localePreference;
  settingsLocaleSummary.textContent = localeLabel();
  resetLocaleButton.disabled = !localePreferenceModified();
}

function updateLocaleFromSettings() {
  setLocalePreference(localeSelect.value);
  renderSettingsPanel();
  status.textContent = t("status.languageChanged");
}

function resetLocalePreference() {
  setLocalePreference(defaultLocale);
  renderSettingsPanel();
  status.textContent = t("status.languageReset");
}

function applyLocaleStrings() {
  const textTargets = [
    [gridTabButton, "nav.grid"],
    [sqlTabButton, "nav.sql"],
    [profileTabButton, "nav.profile"],
    [settingsTabButton, "nav.settings"],
    [shortcutsTabButton, "nav.shortcuts"],
    [paletteButton, "nav.command"],
    [openButton, "file.open"],
    [copyFormatButton, "edit.copy"],
    [filterButton, "view.filter"],
    [filterBuilderButton, "view.builder"],
    [sortButton, "view.sort"],
    [findButton, "edit.find"],
    [replacePreviewButton, "edit.preview"],
    [replaceButton, "edit.replace"],
    [replaceAllButton, "edit.all"],
    [diffButton, "diff.compare"],
    [readOnlyButton, "file.readOnly"],
    [exportButton, "file.export"],
    [saveButton, "file.save"],
    [saveAsButton, "file.saveAs"],
    [restoreBackupButton, "file.restore"],
    [splitEditorButton, "workbench.split"],
    [splitOrientationButton, "workbench.orientation"],
    [focusEditorGroupButton, "workbench.focus"],
    [moveEditorTabButton, "workbench.move"],
    [closeSplitEditorButton, "workbench.close"],
    [settingsPanel?.querySelector(".settings-header strong"), "settings.title"],
    [settingsLocaleTitle, "settings.language"],
    [localeSelectLabel, "settings.language"],
    [resetLocaleButton, "settings.resetLanguage"],
    [settingsPanel?.querySelector('[data-settings-section="saved-views"] header strong'), "settings.savedViews"],
    [settingsPanel?.querySelector('[data-settings-section="theme"] header strong'), "settings.theme"],
    [settingsPanel?.querySelector('[data-settings-section="external-changes"] header strong'), "settings.externalChanges"],
    [settingsPanel?.querySelector('[data-settings-section="updates"] header strong'), "settings.updates"],
    [settingsPanel?.querySelector('[data-settings-section="link-protocols"] header strong'), "settings.linkProtocols"],
    [settingsPanel?.querySelector('[data-settings-section="quote-policy"] header strong'), "settings.quotePolicy"],
    [settingsPanel?.querySelector('[data-settings-section="editor-appearance"] header strong'), "settings.editorAppearance"],
    [settingsPanel?.querySelector('[data-settings-section="file-format-presets"] header strong'), "settings.fileFormatPresets"],
  ];
  for (const [element, key] of textTargets) {
    if (element) element.textContent = t(key);
  }
  if (shortcutsTabButton) {
    shortcutsTabButton.title = t("settings.keyboardShortcuts");
    shortcutsTabButton.setAttribute("aria-label", t("settings.keyboardShortcuts"));
  }
  const copyHeaderLabel = copyHeadersToggle?.nextElementSibling;
  if (copyHeaderLabel) copyHeaderLabel.textContent = t("edit.headers");
  if (recentFilterSelect?.options?.[0]) recentFilterSelect.options[0].textContent = t("view.filters");
  if (recentFilterSelect) {
    recentFilterSelect.setAttribute("aria-label", t("view.filters.aria"));
    recentFilterSelect.title = t("view.filters.aria");
  }
  if (viewChips) viewChips.setAttribute("aria-label", t("view.chips.aria"));
  const stableSortLabel = columnStableSortToggle?.closest("label")?.querySelector("span");
  if (stableSortLabel) stableSortLabel.textContent = t("column.stableSort");
  const transformLabel = columnTransformMode?.closest("label")?.querySelector("span");
  if (transformLabel) transformLabel.textContent = t("column.textTransform");
  if (columnTransformMode) {
    columnTransformMode.setAttribute("aria-label", t("column.textTransform"));
    applyColumnTransformOptionLabels();
  }
  if (columnTransformApply) columnTransformApply.textContent = t("column.applyTransform");
  if (columnMenuValues) columnMenuValues.setAttribute("aria-label", t("column.values"));
  if (columnApplyValues) columnApplyValues.textContent = t("column.applyValues");
  if (columnHide) columnHide.textContent = t("column.hide");
  if (columnShowAll) columnShowAll.textContent = t("column.showAll");
  if (columnClearView) columnClearView.textContent = t("column.clearView");
  if (settingsSearch) settingsSearch.placeholder = t("settings.searchPlaceholder");
  applyDataI18n();
  syncThemeControls();
  syncAutoRefreshControls();
  syncUpdateCheckControls();
  syncQuotePolicyControls();
  syncEditorAppearanceControls();
  updateFormatStatus();
  if (externalChangePanel && !externalChangePanel.hidden) updateExternalChangePanel();
  if (dirtyClosePanel && !dirtyClosePanel.hidden && pendingDirtyCloseTab) updateDirtyClosePanel();
  syncAboutSupportPanel();
  applyFindLocaleStrings();
  applyConditionLocaleStrings();
  applyProfileLocaleStrings();
  applySQLLocaleStrings();
  applyDiffLocaleStrings();
  renderViewChips();
  renderFormatPresetSelect();
  if (!documentId && status && statusReadyLabels.has(status.textContent)) {
    status.textContent = t("status.ready");
  }
  document.body.dataset.localeLabel = localeLabel();
}

function applyColumnTransformOptionLabels() {
  if (!columnTransformMode) return;
  for (const option of columnTransformMode.options) {
    const label = translationOrEmpty(`text.mode.${option.value}`);
    if (label) option.textContent = label;
  }
}

function applyDataI18n(root = document) {
  root.querySelectorAll("[data-i18n]").forEach((element) => {
    element.textContent = t(element.dataset.i18n);
  });
  root.querySelectorAll("[data-i18n-placeholder]").forEach((element) => {
    element.placeholder = t(element.dataset.i18nPlaceholder);
  });
  root.querySelectorAll("[data-i18n-aria-label]").forEach((element) => {
    element.setAttribute("aria-label", t(element.dataset.i18nAriaLabel));
  });
  root.querySelectorAll("[data-i18n-title]").forEach((element) => {
    element.title = t(element.dataset.i18nTitle);
  });
}

function applyFindLocaleStrings() {
  if (commandInput) commandInput.placeholder = t("find.placeholder");
  if (replaceInput) replaceInput.placeholder = t("find.replacePlaceholder");
  if (findButton) findButton.title = t("edit.find");
  if (cancelFindButton) cancelFindButton.title = t("common.cancel");
  if (findCaseButton) findCaseButton.title = t("find.matchCase");
  if (findWholeButton) findWholeButton.title = t("find.wholeCell");
  if (findRegexButton) findRegexButton.title = t("find.regex");
  if (findSelectionButton) {
    findSelectionButton.title = t("find.selection");
    findSelectionButton.textContent = t("find.selectionShort");
  }
  if (findPrevButton) findPrevButton.title = t("find.previous");
  if (findNextButton) findNextButton.title = t("find.next");
  if (replacePreviewButton) replacePreviewButton.title = t("find.previewTitle");
  if (replaceButton) replaceButton.title = t("find.replaceTitle");
  if (replaceAllButton) replaceAllButton.title = t("find.replaceAllTitle");
  updateFindScopeLabel();
}

function updateFindScopeLabel() {
  const option = findScopeSelect.options[1];
  option.dataset.i18n = metadata?.workbook?.mergedSheets?.length ? "find.scopeMerged" : metadata?.workbook ? "find.scopeSheet" : "find.scopeSource";
  option.textContent = t(option.dataset.i18n);
}

function conditionOperatorLabelKeys() {
  return {
    contains: "condition.operator.contains",
    notContains: "condition.operator.notContains",
    equals: "condition.operator.equals",
    notEquals: "condition.operator.notEquals",
    inList: "condition.operator.inList",
    notInList: "condition.operator.notInList",
    startsWith: "condition.operator.startsWith",
    endsWith: "condition.operator.endsWith",
    blank: "condition.operator.blank",
    notBlank: "condition.operator.notBlank",
    booleanTrue: "condition.operator.booleanTrue",
    booleanFalse: "condition.operator.booleanFalse",
    dateEquals: "condition.operator.dateEquals",
    dateBefore: "condition.operator.dateBefore",
    dateAfter: "condition.operator.dateAfter",
    dateOnOrBefore: "condition.operator.dateOnOrBefore",
    dateOnOrAfter: "condition.operator.dateOnOrAfter",
    gt: "condition.operator.gt",
    gte: "condition.operator.gte",
    lt: "condition.operator.lt",
    lte: "condition.operator.lte",
    between: "condition.operator.between",
    notBetween: "condition.operator.notBetween",
  };
}

function conditionTemplateLabelKeys() {
  return {
    "": "condition.template.choose",
    selectedEquals: "condition.template.selectedEquals",
    selectedContains: "condition.template.selectedContains",
    selectedNotContains: "condition.template.selectedNotContains",
    selectedNotEquals: "condition.template.selectedNotEquals",
    activeBlank: "condition.template.activeBlank",
    activeNotBlank: "condition.template.activeNotBlank",
    activeTrue: "condition.template.activeTrue",
    activeFalse: "condition.template.activeFalse",
  };
}

function conditionTreeActionLabelKeys() {
  return {
    "": "condition.treeAction.choose",
    groupAll: "condition.groupAll",
    allAnd: "condition.allAnd",
    allOr: "condition.allOr",
    balance: "condition.balanceGroups",
    clearGroups: "condition.clearGroups",
  };
}

function applyConditionLocaleStrings() {
  const dialog = conditionPanel?.querySelector(".condition-panel");
  const templateBar = conditionPanel?.querySelector(".condition-template-bar");
  const shortcutStrip = conditionShortcutStrip ?? conditionPanel?.querySelector(".condition-shortcut-strip");
  const actionBar = conditionPanel?.querySelector(".condition-actions");
  const previewPanel = conditionPanel?.querySelector(".condition-preview-panel");
  if (filterBuilderButton) filterBuilderButton.title = t("condition.title");
  if (dialog) dialog.setAttribute("aria-label", t("condition.title"));
  if (templateBar) templateBar.setAttribute("aria-label", t("condition.quickConditions"));
  if (shortcutStrip) {
    shortcutStrip.setAttribute("aria-label", t("condition.shortcutsAria"));
    document.body.dataset.conditionShortcutHints = String(shortcutStrip.querySelectorAll("kbd").length);
  }
  if (actionBar) actionBar.setAttribute("aria-label", t("condition.actionsAria"));
  if (previewPanel) previewPanel.setAttribute("aria-label", t("condition.previewTitle"));
  if (conditionTemplateSelect) conditionTemplateSelect.setAttribute("aria-label", t("condition.quickConditions"));
  if (conditionPrimaryOpenGroup) {
    conditionPrimaryOpenGroup.setAttribute("aria-label", tf("condition.group.openAria", { number: 1 }));
    const label = conditionPrimaryOpenGroup.closest("label");
    if (label) label.title = t("condition.group.openTitle");
  }
  if (conditionPrimaryCloseGroup) {
    conditionPrimaryCloseGroup.setAttribute("aria-label", tf("condition.group.closeAria", { number: 1 }));
    const label = conditionPrimaryCloseGroup.closest("label");
    if (label) label.title = t("condition.group.closeTitle");
  }
  if (conditionColumn) conditionColumn.setAttribute("aria-label", tf("condition.columnAria", { number: 1 }));
  if (conditionOperator) conditionOperator.setAttribute("aria-label", tf("condition.operatorAria", { number: 1 }));
  if (conditionValue) conditionValue.setAttribute("aria-label", tf("condition.valueAria", { number: 1 }));
  if (conditionTreeActionSelect) conditionTreeActionSelect.setAttribute("aria-label", t("condition.treeActionAria"));
  if (conditionRows) conditionRows.setAttribute("aria-label", t("condition.additional"));
  if (conditionPreviewText && conditionPreviewText.dataset.previewState !== "ready") {
    renderConditionPreview("", conditionPreviewText.dataset.previewState || "idle");
  }
  setSelectOptionLabels(conditionTemplateSelect, conditionTemplateLabelKeys());
  setSelectOptionLabels(conditionOperator, conditionOperatorLabelKeys());
  setSelectOptionLabels(conditionTreeActionSelect, conditionTreeActionLabelKeys());
  if (conditionRows?.querySelector(".condition-row-extra")) {
    readConditionExtraRowsFromDOM();
    renderConditionExtraRows();
  } else {
    updateConditionValueState();
  }
}

function applyProfileLocaleStrings() {
  if (profilePanel) profilePanel.setAttribute("aria-label", t("profile.panelAria"));
  const profileToolbar = profilePanel?.querySelector(".profile-toolbar");
  if (profileToolbar) profileToolbar.setAttribute("aria-label", t("profile.toolbarAria"));
  const profileSchemaManager = profilePanel?.querySelector(".profile-schema-manager");
  if (profileSchemaManager) profileSchemaManager.setAttribute("aria-label", t("profile.schemaManagerAria"));
  if (profileSchemaNameInput) profileSchemaNameInput.setAttribute("aria-label", t("profile.schemaNameAria"));
  if (savedProfileSchemaSelect) savedProfileSchemaSelect.setAttribute("aria-label", t("profile.savedSchemasAria"));
  if (profileSchemaImportText) profileSchemaImportText.setAttribute("aria-label", t("profile.schemaImportAria"));
  if (profileSchemaInput) profileSchemaInput.setAttribute("aria-label", t("profile.schemaJsonAria"));
  const profileRuleBuilder = profilePanel?.querySelector("#profileRuleBuilder");
  if (profileRuleBuilder) profileRuleBuilder.setAttribute("aria-label", t("profile.ruleBuilderAria"));
  if (profileRuleList) profileRuleList.setAttribute("aria-label", t("profile.ruleListAria"));
  setSelectOptionLabels(profileRuleTypeSelect, {
    "": "profile.type.any",
    string: "profile.type.string",
    number: "profile.type.number",
    integer: "profile.type.integer",
    decimal: "profile.type.decimal",
    boolean: "profile.type.boolean",
    date: "profile.type.date",
    datetime: "profile.type.datetime",
    time: "profile.type.time",
    year: "profile.type.year",
    yearmonth: "profile.type.yearmonth",
  });
  if (savedProfileSchemaSelect?.options?.[0]) {
    savedProfileSchemaSelect.options[0].textContent = t("profile.savedSchemas");
  }
  if (editingProfileRuleIndex >= 0) {
    saveProfileRuleButton.textContent = t("profile.rule.update");
  }
}

function applySQLLocaleStrings() {
  const textTargets = [
    [runSqlButton, "sql.run"],
    [cancelSqlButton, "common.cancel"],
    [clearSqlHistoryButton, "sql.clear"],
  ];
  for (const [element, key] of textTargets) {
    if (element) element.textContent = t(key);
  }
  if (cancelSqlButton) cancelSqlButton.title = t("common.cancel");
  if (sqlPanel) sqlPanel.setAttribute("aria-label", t("sql.panelAria"));
  if (sqlInput) sqlInput.setAttribute("aria-label", t("sql.queryAria"));
  if (sqlResultFormatSelect) sqlResultFormatSelect.setAttribute("aria-label", t("sql.resultFormatAria"));
  if (sqlPaneSizeInput) {
    const label = t("sql.paneSizeAria");
    sqlPaneSizeInput.setAttribute("aria-label", label);
    sqlPaneSizeInput.title = label;
  }
  const historyRow = sqlHistoryList?.closest(".sql-history-row");
  if (historyRow) historyRow.setAttribute("aria-label", t("sql.historyAria"));
  syncSQLResultActions();
}

function applyDiffLocaleStrings() {
  if (diffPanel) diffPanel.setAttribute("aria-label", t("diff.panelAria"));
  if (leftDiffPath) leftDiffPath.setAttribute("aria-label", t("diff.leftPathAria"));
  if (rightDiffPath) rightDiffPath.setAttribute("aria-label", t("diff.rightPathAria"));
  const diffOptions = diffPanel?.querySelector(".diff-options");
  if (diffOptions) diffOptions.setAttribute("aria-label", t("diff.optionsAria"));
  if (diffKeyColumn) diffKeyColumn.setAttribute("aria-label", t("diff.keyColumnAria"));
  if (diffIgnoredColumns) diffIgnoredColumns.setAttribute("aria-label", t("diff.ignoredColumnsAria"));
  const diffFilterRow = diffPanel?.querySelector(".diff-filter-row");
  if (diffFilterRow) diffFilterRow.setAttribute("aria-label", t("diff.filterRowAria"));
  if (diffStatusFilter) diffStatusFilter.setAttribute("aria-label", t("diff.statusFilterAria"));
  if (diffSearchInput) diffSearchInput.setAttribute("aria-label", t("diff.searchAria"));
  if (diffSortSelect) diffSortSelect.setAttribute("aria-label", t("diff.sortAria"));
  if (diffRightText) diffRightText.setAttribute("aria-label", t("diff.rightTextAria"));
  const textTargets = [
    [runDiffButton, "diff.run"],
    [diffIgnoreCaseLabel, "diff.ignoreCase"],
    [diffIgnoreWhitespaceLabel, "diff.ignoreWhitespace"],
    [diffMatchHeadersLabel, "diff.matchHeaders"],
    [diffClearFilterButton, "diff.clear"],
    [diffRightTextModeLabel, "diff.rightTextMode"],
    [diffPasteClipboardButton, "diff.pasteClipboard"],
  ];
  for (const [element, key] of textTargets) {
    if (element) element.textContent = t(key);
  }
  setDiffPlaceholder(diffKeyColumn, "diff.keyColumnPlaceholder");
  setDiffPlaceholder(diffIgnoredColumns, "diff.ignoredColumnsPlaceholder");
  setDiffPlaceholder(diffSearchInput, "diff.searchPlaceholder");
  setDiffPlaceholder(diffRightText, "diff.rightTextPlaceholder");
  if (diffPrevButton) {
    const previousLabel = t("diff.previousDifference");
    diffPrevButton.title = previousLabel;
    diffPrevButton.setAttribute("aria-label", previousLabel);
  }
  if (diffNextButton) {
    const nextLabel = t("diff.nextDifference");
    diffNextButton.title = nextLabel;
    diffNextButton.setAttribute("aria-label", nextLabel);
  }
  setSelectOptionLabels(diffStatusFilter, {
    all: "diff.status.all",
    differences: "diff.status.differences",
    changed: "diff.status.changed",
    added: "diff.status.added",
    deleted: "diff.status.deleted",
    unchanged: "diff.status.unchanged",
  });
  setSelectOptionLabels(diffSortSelect, {
    source: "diff.sort.source",
    status: "diff.sort.status",
    leftRow: "diff.sort.leftRow",
    rightRow: "diff.sort.rightRow",
    leftText: "diff.sort.leftText",
    rightText: "diff.sort.rightText",
  });
  setDiffSortDirection(diffSortDirection());
}

function setDiffPlaceholder(element, key) {
  if (element) element.placeholder = t(key);
}

function setSelectOptionLabels(select, labels) {
  if (!select) return;
  for (const option of select.options) {
    const key = labels[option.value];
    if (key) option.textContent = t(key);
  }
}

function normalizeThemePreference(preference) {
  return themePreferences.includes(preference) ? preference : defaultThemePreference;
}

function themePreferenceLabel(preference = themePreference) {
  const labels = {
    light: "settings.theme.light",
    dark: "settings.theme.dark",
    "high-contrast": "settings.theme.highContrast",
    system: "settings.theme.system",
  };
  return t(labels[preference] || labels[defaultThemePreference]);
}

function applyTheme(preference, announce = true) {
  preference = normalizeThemePreference(preference);
  themePreference = preference;
  localStorage.setItem(themeStorageKey, preference);
  const resolved = preference === "system"
    ? (themeMediaQuery.matches ? "dark" : "light")
    : preference;
  document.body.dataset.theme = resolved;
  document.body.dataset.themePreference = preference;
  syncThemeControls();
  refreshThemeColors();
  draw();
  if (announce && status) {
    const label = preference === "system"
      ? tf("settings.theme.summarySystem", { resolved: themePreferenceLabel(resolved) })
      : themePreferenceLabel(preference);
    status.textContent = tf("settings.status.theme", { label });
  }
}

function cycleTheme() {
  const order = themePreferences;
  const current = order.includes(themePreference) ? order.indexOf(themePreference) : order.indexOf(defaultThemePreference);
  applyTheme(order[(current + 1) % order.length]);
}

function syncThemeControls() {
  if (!themePreferenceSelect) return;
  themePreferenceSelect.value = themePreference;
  const resolved = document.body.dataset.theme || defaultThemePreference;
  settingsThemeSummary.textContent = themePreference === "system"
    ? tf("settings.theme.summarySystem", { resolved: themePreferenceLabel(resolved) })
    : themePreferenceLabel(themePreference);
  resetThemePreferenceButton.disabled = !themePreferenceModified();
}

function themePreferenceModified() {
  return themePreference !== defaultThemePreference;
}

function updateThemeFromSettings() {
  applyTheme(themePreferenceSelect.value);
  renderSettingsPanel();
}

function resetThemePreference() {
  applyTheme(defaultThemePreference);
  renderSettingsPanel();
}

function normalizeAutoRefreshMode(value) {
  return autoRefreshModes.includes(value) ? value : defaultAutoRefreshMode;
}

function autoRefreshModeLabel(mode = autoRefreshMode) {
  return mode === "notify" ? t("settings.autoRefresh.notify") : t("settings.autoRefresh.clean");
}

function setAutoRefreshMode(mode, persist = true) {
  autoRefreshMode = normalizeAutoRefreshMode(mode);
  if (persist) {
    localStorage.setItem(autoRefreshStorageKey, autoRefreshMode);
  }
  document.body.dataset.autoRefreshMode = autoRefreshMode;
  syncAutoRefreshControls();
}

function syncAutoRefreshControls() {
  if (!autoRefreshModeSelect) return;
  autoRefreshModeSelect.value = autoRefreshMode;
  settingsRefreshSummary.textContent = autoRefreshModeLabel();
  resetAutoRefreshButton.disabled = !autoRefreshModeModified();
}

function autoRefreshModeModified() {
  return autoRefreshMode !== defaultAutoRefreshMode;
}

function updateAutoRefreshModeFromSettings() {
  setAutoRefreshMode(autoRefreshModeSelect.value);
  renderSettingsPanel();
  status.textContent = autoRefreshMode === "clean"
    ? t("settings.status.autoRefreshClean")
    : t("settings.status.autoRefreshNotify");
}

function resetAutoRefreshMode() {
  setAutoRefreshMode(defaultAutoRefreshMode);
  renderSettingsPanel();
  status.textContent = t("settings.status.autoRefreshReset");
}

function normalizeUpdateCheckMode(value) {
  return updateCheckModes.includes(value) ? value : defaultUpdateCheckMode;
}

function updateCheckModeLabel(mode = updateCheckMode) {
  const labels = {
    automatic: "settings.update.automatic",
    manual: "settings.update.manual",
    off: "settings.update.off",
  };
  return t(labels[mode] || labels[defaultUpdateCheckMode]);
}

function localizedUpdateCheckMessage(message) {
  if (!message) return t("settings.update.statusCompleted");
  if (message === "No remote update feed is configured for the local prototype.") {
    return t("settings.update.resultLocalPrototype");
  }
  return message;
}

function loadUpdateCheckState() {
  try {
    return JSON.parse(localStorage.getItem(updateCheckResultStorageKey) || "{}");
  } catch {
    return {};
  }
}

function saveUpdateCheckState(state) {
  updateCheckState = { ...state };
  try {
    localStorage.setItem(updateCheckResultStorageKey, JSON.stringify(updateCheckState));
  } catch {
    status.textContent = t("settings.update.statusResultSaveFailed");
  }
}

function setUpdateCheckMode(mode, persist = true) {
  updateCheckMode = normalizeUpdateCheckMode(mode);
  if (persist) {
    localStorage.setItem(updateCheckStorageKey, updateCheckMode);
  }
  document.body.dataset.updateCheckMode = updateCheckMode;
  syncUpdateCheckControls();
}

function updateCheckModeModified() {
  return updateCheckMode !== defaultUpdateCheckMode;
}

function syncUpdateCheckControls() {
  if (!updateCheckModeSelect) return;
  updateCheckModeSelect.value = updateCheckMode;
  const modeLabel = updateCheckModeLabel();
  settingsUpdateSummary.textContent = updateCheckState?.checkedAt
    ? tf("settings.update.summaryLast", { mode: modeLabel, time: new Date(updateCheckState.checkedAt).toLocaleString(localeLanguageTag()) })
    : modeLabel;
  const checksDisabled = updateCheckMode === "off";
  checkForUpdatesButton.disabled = checksDisabled;
  checkForUpdatesButton.setAttribute("aria-disabled", String(checksDisabled));
  resetUpdateChecksButton.disabled = !updateCheckModeModified() && !updateCheckState?.checkedAt;
  if (updateCheckResult) {
    updateCheckResult.textContent = updateCheckState?.message || t("settings.noUpdateCheck");
  }
  document.body.dataset.updateCheckSummary = settingsUpdateSummary.textContent;
  document.body.dataset.updateCheckLastSource = updateCheckState?.source || "";
  document.body.dataset.updateCheckLastStatus = updateCheckState?.status || "";
  document.body.dataset.updateCheckCount = String(Number(document.body.dataset.updateCheckCount || "0"));
  syncAboutSupportPanel();
}

function syncAboutSupportPanel() {
  if (!aboutSupportPanel) return;
  if (aboutUpdateSummary) aboutUpdateSummary.textContent = settingsUpdateSummary?.textContent || updateCheckModeLabel();
  if (aboutUpdateResult) aboutUpdateResult.textContent = updateCheckState?.message || t("settings.noUpdateCheck");
  if (aboutCheckUpdatesButton) {
    const disabled = updateCheckMode === "off";
    aboutCheckUpdatesButton.disabled = disabled;
    aboutCheckUpdatesButton.setAttribute("aria-disabled", String(disabled));
  }
  document.body.dataset.aboutSupportStatus = `${updateCheckMode}:${updateCheckState?.status || "none"}`;
}

function openAboutSupportPanel() {
  syncAboutSupportPanel();
  aboutSupportPanel.hidden = false;
  document.body.dataset.aboutSupportPanel = "open";
  closeAboutSupportButton?.focus();
}

function closeAboutSupportPanel() {
  aboutSupportPanel.hidden = true;
  document.body.dataset.aboutSupportPanel = "closed";
  canvas.focus();
}

async function runAboutSupportUpdateCheck() {
  await checkForUpdates("manual");
  syncAboutSupportPanel();
}

function updateUpdateCheckModeFromSettings() {
  setUpdateCheckMode(updateCheckModeSelect.value);
  renderSettingsPanel();
  if (updateCheckMode === "automatic") {
    status.textContent = t("settings.status.updateAutomatic");
  } else if (updateCheckMode === "manual") {
    status.textContent = t("settings.status.updateManual");
  } else {
    status.textContent = t("settings.status.updateOff");
  }
}

function resetUpdateCheckMode() {
  setUpdateCheckMode(defaultUpdateCheckMode);
  updateCheckState = {};
  localStorage.removeItem(updateCheckResultStorageKey);
  syncUpdateCheckControls();
  renderSettingsPanel();
  status.textContent = t("settings.status.updateReset");
}

async function checkForUpdates(source = "manual") {
  if (updateCheckMode === "off") {
    document.body.dataset.updateCheckSkipped = `${source}:off`;
    status.textContent = t("settings.status.updateOff");
    syncUpdateCheckControls();
    return;
  }
  document.body.dataset.updateCheckInFlight = source;
  try {
    const response = await fetch(`/api/update-check?source=${encodeURIComponent(source)}`);
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error ?? "update check failed");
    const nextState = {
      status: payload.status || "unknown",
      source: payload.source || source,
      currentVersion: payload.currentVersion || "",
      latestVersion: payload.latestVersion || "",
      checkedAt: payload.checkedAt || new Date().toISOString(),
      message: localizedUpdateCheckMessage(payload.message),
    };
    saveUpdateCheckState(nextState);
    document.body.dataset.updateCheckCount = String(Number(document.body.dataset.updateCheckCount || "0") + 1);
    document.body.dataset.updateCheckSkipped = "";
    if (source !== "startup") {
      status.textContent = t("settings.update.statusCompleted");
    }
  } catch (error) {
    const nextState = {
      status: "error",
      source,
      checkedAt: new Date().toISOString(),
      message: tf("settings.update.statusFailed", { message: error.message }),
    };
    saveUpdateCheckState(nextState);
    if (source !== "startup") {
      status.textContent = nextState.message;
    }
  } finally {
    document.body.dataset.updateCheckInFlight = "";
    syncUpdateCheckControls();
    if (viewMode === "settings") renderSettingsPanel();
  }
}

function maybeRunStartupUpdateCheck() {
  if (updateCheckMode !== "automatic") {
    document.body.dataset.updateStartupCheck = `skipped:${updateCheckMode}`;
    document.body.dataset.updateCheckSkipped = `startup:${updateCheckMode}`;
    syncUpdateCheckControls();
    return;
  }
  document.body.dataset.updateStartupCheck = "running";
  checkForUpdates("startup").then(() => {
    document.body.dataset.updateStartupCheck = "completed";
  });
}

function normalizeFilterHistoryLimit(value) {
  const number = Number(value);
  return filterHistoryLimitOptions.includes(number) ? number : defaultFilterHistoryLimit;
}

function filterHistoryLimitLabel(limit = filterHistoryLimit) {
  const normalized = normalizeFilterHistoryLimit(limit);
  if (normalized === 0) return t("settings.savedViews.historyOff");
  return tf("settings.savedViews.historyKeep", { count: formatCount(normalized) });
}

function setFilterHistoryLimit(limit, persist = true) {
  filterHistoryLimit = normalizeFilterHistoryLimit(limit);
  if (persist) {
    localStorage.setItem(filterHistoryLimitStorageKey, String(filterHistoryLimit));
  }
  if (filterHistoryLimit === 0) {
    saveRecentFilters([]);
  } else {
    saveRecentFilters(recentFilters());
  }
  syncFilterHistoryControls();
  refreshFilterDropdown();
}

function syncFilterHistoryControls() {
  if (!filterHistoryLimitSelect) return;
  filterHistoryLimitSelect.value = String(filterHistoryLimit);
  for (const option of filterHistoryLimitSelect.options) {
    option.textContent = filterHistoryLimitLabel(option.value);
  }
  clearRecentFiltersButton.disabled = recentFilters().length === 0;
  document.body.dataset.filterHistoryLimit = String(filterHistoryLimit);
}

function filterHistoryLimitModified() {
  return filterHistoryLimit !== defaultFilterHistoryLimit;
}

function savedViewsSettingsModified({ filters = savedFilters(), recent = recentFilters(), sorts = savedSorts() } = {}) {
  return filters.length > 0 || recent.length > 0 || sorts.length > 0 || filterHistoryLimitModified();
}

function updateFilterHistoryLimitFromSettings() {
  setFilterHistoryLimit(filterHistoryLimitSelect.value);
  renderSettingsPanel();
  status.textContent = filterHistoryLimit === 0
    ? t("view.status.filterHistoryOff")
    : tf("view.status.filterHistoryKeep", { count: formatCount(filterHistoryLimit) });
}

async function clearRecentFilters() {
  if (!await saveRecentFilters([])) return;
  refreshFilterDropdown();
  renderSettingsPanel();
  status.textContent = t("view.status.clearedRecentFilters");
}

async function resetSavedViewsSettings() {
  const before = {
    filters: savedFilters().length,
    recent: recentFilters().length,
    sorts: savedSorts().length,
    history: filterHistoryLimit,
  };
  if (!await saveSavedFilters([]) || !await saveSavedSorts([])) return;
  filterHistoryLimit = defaultFilterHistoryLimit;
  localStorage.setItem(filterHistoryLimitStorageKey, String(filterHistoryLimit));
  if (!await saveRecentFilters([])) return;
  if (savedViewImportPanel) savedViewImportPanel.hidden = true;
  if (savedViewImportText) savedViewImportText.value = "";
  document.body.dataset.savedViewImportPanel = "closed";
  document.body.dataset.savedViewsReset = `${before.filters}:${before.recent}:${before.sorts}:${before.history}->0:0:0:${filterHistoryLimit}`;
  refreshFilterDropdown([], []);
  renderViewChips();
  renderSettingsPanel();
  status.textContent = t("settings.savedViews.statusReset");
}

function loadCustomLinkProtocols() {
  try {
    const stored = localStorage.getItem(customLinkProtocolsStorageKey);
    if (stored == null) return [...defaultCustomLinkProtocols];
    const parsed = JSON.parse(stored);
    const normalized = normalizeCustomLinkProtocols(parsed);
    return normalized.error ? [...defaultCustomLinkProtocols] : normalized.protocols;
  } catch {
    return [...defaultCustomLinkProtocols];
  }
}

function normalizeCustomLinkProtocols(value) {
  const rawItems = Array.isArray(value)
    ? value
    : String(value ?? "").split(/[,\s]+/);
  const protocols = [];
  const seen = new Set();
  for (const item of rawItems) {
    const protocol = normalizeCustomLinkProtocol(item);
    if (!protocol) continue;
    if (blockedLinkProtocols.has(`${protocol}:`)) {
      return { protocols: [], error: "unsafe", protocol };
    }
    if (trustedLinkProtocols.has(`${protocol}:`)) continue;
    if (!seen.has(protocol)) {
      seen.add(protocol);
      protocols.push(protocol);
    }
  }
  return { protocols: protocols.slice(0, 24), error: "" };
}

function normalizeCustomLinkProtocol(value) {
  const protocol = String(value ?? "").trim().toLowerCase().replace(/:$/, "");
  if (!protocol) return "";
  return /^[a-z][a-z0-9+.-]*$/.test(protocol) ? protocol : "";
}

function customLinkProtocolLabel() {
  return customLinkProtocols.length ? customLinkProtocols.join(", ") : t("settings.linkProtocols.none");
}

function customLinkProtocolsModified() {
  return JSON.stringify(customLinkProtocols) !== JSON.stringify(defaultCustomLinkProtocols);
}

function syncCustomLinkProtocolControls() {
  if (!customLinkProtocolsInput) return;
  customLinkProtocolsInput.value = customLinkProtocols.join(", ");
  settingsLinkSummary.textContent = customLinkProtocolLabel();
  resetCustomLinkProtocolsButton.disabled = !customLinkProtocolsModified();
  document.body.dataset.customLinkProtocols = customLinkProtocols.join(",");
  document.body.dataset.confirmedCustomLinkProtocols = confirmedCustomLinkProtocols.join(",");
}

function applyCustomLinkProtocols(nextProtocols, announce = true) {
  customLinkProtocols = [...nextProtocols];
  localStorage.setItem(customLinkProtocolsStorageKey, JSON.stringify(customLinkProtocols));
  persistConfirmedCustomLinkProtocols();
  syncCustomLinkProtocolControls();
  syncCellLinkState(cellValueInput.value);
  if (announce) {
    status.textContent = tf("settings.linkProtocols.statusAllowed", { protocols: customLinkProtocolLabel() });
  }
}

function updateCustomLinkProtocolsFromSettings() {
  const normalized = normalizeCustomLinkProtocols(customLinkProtocolsInput.value);
  if (normalized.error) {
    status.textContent = normalized.error === "unsafe"
      ? tf("settings.linkProtocols.errorUnsafe", { protocol: normalized.protocol || "" })
      : normalized.error;
    return;
  }
  applyCustomLinkProtocols(normalized.protocols);
  renderSettingsPanel();
}

function resetCustomLinkProtocols() {
  applyCustomLinkProtocols(defaultCustomLinkProtocols);
  renderSettingsPanel();
  status.textContent = t("settings.linkProtocols.statusReset");
}

function loadConfirmedCustomLinkProtocols() {
  try {
    return normalizeConfirmedCustomLinkProtocols(JSON.parse(localStorage.getItem(confirmedCustomLinkProtocolsStorageKey) || "[]"));
  } catch {
    return [];
  }
}

function normalizeConfirmedCustomLinkProtocols(value) {
  const normalized = normalizeCustomLinkProtocols(value);
  if (normalized.error) return [];
  return normalized.protocols.filter((protocol) => customLinkProtocols.includes(protocol));
}

function persistConfirmedCustomLinkProtocols() {
  confirmedCustomLinkProtocols = normalizeConfirmedCustomLinkProtocols(confirmedCustomLinkProtocols);
  localStorage.setItem(confirmedCustomLinkProtocolsStorageKey, JSON.stringify(confirmedCustomLinkProtocols));
  document.body.dataset.confirmedCustomLinkProtocols = confirmedCustomLinkProtocols.join(",");
}

function rememberCustomLinkProtocol(protocol) {
  const normalized = normalizeCustomLinkProtocol(protocol);
  if (!normalized || !customLinkProtocols.includes(normalized)) return;
  confirmedCustomLinkProtocols = [
    normalized,
    ...confirmedCustomLinkProtocols.filter((item) => item !== normalized),
  ];
  persistConfirmedCustomLinkProtocols();
}

function loadEditorAppearance() {
  try {
    return normalizeEditorAppearance(JSON.parse(localStorage.getItem(editorAppearanceStorageKey) || "{}"));
  } catch {
    return { ...defaultEditorAppearance };
  }
}

function normalizeEditorAppearance(value) {
  const fontValue = (candidate, fallback) => (editorFontFamilies[candidate] ? candidate : fallback);
  return {
    gridFont: fontValue(value?.gridFont, defaultEditorAppearance.gridFont),
    gridSize: clampFontSize(value?.gridSize, defaultEditorAppearance.gridSize),
    gridRowHeight: clampGridRowHeight(value?.gridRowHeight, defaultEditorAppearance.gridRowHeight),
    editorFont: fontValue(value?.editorFont, defaultEditorAppearance.editorFont),
    editorSize: clampFontSize(value?.editorSize, defaultEditorAppearance.editorSize),
  };
}

function clampFontSize(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(parsed) ? Math.max(11, Math.min(18, parsed)) : fallback;
}

function clampGridRowHeight(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(parsed) ? Math.max(22, Math.min(44, parsed)) : fallback;
}

function applyEditorAppearance(next, persist = true) {
  editorAppearance = normalizeEditorAppearance(next);
  if (persist) {
    localStorage.setItem(editorAppearanceStorageKey, JSON.stringify(editorAppearance));
  }
  const root = document.documentElement;
  root.style.setProperty("--grid-font-family", editorFontFamilies[editorAppearance.gridFont]);
  root.style.setProperty("--grid-font-size", `${editorAppearance.gridSize}px`);
  root.style.setProperty("--editor-font-family", editorFontFamilies[editorAppearance.editorFont]);
  root.style.setProperty("--editor-font-size", `${editorAppearance.editorSize}px`);
  rowHeight = editorAppearance.gridRowHeight;
  scrollY = Math.max(0, Math.min(maxVerticalScroll(), scrollY));
  document.body.dataset.editorAppearance = `${editorAppearance.gridFont}:${editorAppearance.gridSize}:row${editorAppearance.gridRowHeight}/${editorAppearance.editorFont}:${editorAppearance.editorSize}`;
  syncEditorAppearanceControls();
  draw();
}

function syncEditorAppearanceControls() {
  if (!gridFontSelect) return;
  gridFontSelect.value = editorAppearance.gridFont;
  gridFontSizeInput.value = String(editorAppearance.gridSize);
  gridRowHeightSelect.value = String(editorAppearance.gridRowHeight);
  textEditorFontSelect.value = editorAppearance.editorFont;
  textEditorFontSizeInput.value = String(editorAppearance.editorSize);
  settingsAppearanceSummary.textContent = editorAppearanceModified()
    ? tf("settings.appearance.summary", {
        gridFont: t(`settings.appearance.font.${editorAppearance.gridFont}`),
        gridSize: editorAppearance.gridSize,
        rowHeight: editorAppearance.gridRowHeight,
        editorFont: t(`settings.appearance.font.${editorAppearance.editorFont}`),
        editorSize: editorAppearance.editorSize,
      })
    : t("settings.appearance.defaultSummary");
  resetEditorAppearanceButton.disabled = !editorAppearanceModified();
}

function editorAppearanceModified() {
  return JSON.stringify(editorAppearance) !== JSON.stringify(defaultEditorAppearance);
}

function updateEditorAppearanceFromControls() {
  applyEditorAppearance({
    gridFont: gridFontSelect.value,
    gridSize: gridFontSizeInput.value,
    gridRowHeight: gridRowHeightSelect.value,
    editorFont: textEditorFontSelect.value,
    editorSize: textEditorFontSizeInput.value,
  });
  renderSettingsPanel();
  status.textContent = t("settings.appearance.statusUpdated");
}

function resetEditorAppearance() {
  applyEditorAppearance(defaultEditorAppearance);
  renderSettingsPanel();
  status.textContent = t("settings.appearance.statusReset");
}

function gridBodyFont() {
  return `${editorAppearance.gridSize}px ${editorFontFamilies[editorAppearance.gridFont]}`;
}

function refreshThemeColors() {
  const style = getComputedStyle(document.body);
  const read = (name) => style.getPropertyValue(name).trim();
  themeColors = {
    accent: read("--accent"),
    gridBg: read("--grid-bg"),
    gridHeader: read("--grid-header"),
    gridGutter: read("--grid-gutter"),
    gridRow: read("--grid-row"),
    gridRowAlt: read("--grid-row-alt"),
    gridLine: read("--grid-line"),
    gridLineSoft: read("--grid-line-soft"),
    findActiveHighlight: read("--find-active-highlight"),
    findHighlight: read("--find-highlight"),
    muted: read("--muted"),
    panelSubtle: read("--panel-subtle"),
    quoteMarker: read("--quote-marker"),
    quoteMarkerText: read("--quote-marker-text"),
    selectionBg: read("--selection-bg"),
    text: read("--text"),
  };
}

function cssPixelValue(name, fallback) {
  const value = getComputedStyle(document.documentElement).getPropertyValue(name);
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function valueAt(row, col) {
  if (!documentId) return "";
  const aggregateRow = aggregateRowAt(row);
  if (aggregateRow) return aggregateRow.values[sourceColFor(col)] ?? "";
  const record = rows.get(row);
  if (!record) {
    maybeLoadWindow(row);
    return "";
  }
  return record[sourceColFor(col)] ?? "";
}

function cellDisplayTruncated(row, col) {
  return Boolean(largeRead && rows.get(row)?.truncatedColumns?.has(sourceColFor(col)));
}

function cacheDisplayRecord(record, truncated, row) {
  record.truncatedColumns = new Set((truncated || []).filter(cell => cell.row === row).map(cell => cell.column));
  return record;
}

function valueAtSourceColumn(row, sourceCol) {
  if (!documentId) return "";
  const aggregateRow = aggregateRowAt(row);
  if (aggregateRow) return aggregateRow.values[sourceCol] ?? "";
  const record = rows.get(row);
  if (!record) {
    maybeLoadWindow(row);
    return "";
  }
  return record[sourceCol] ?? "";
}

function hasCellAt(row, col) {
  if (aggregateRowAt(row)) return true;
  const record = rows.get(row);
  if (!record) return true;
  return sourceColFor(col) < record.length;
}

function aggregateRowAt(row) {
  if (row < sourceRowCount) return null;
  return aggregateRows[row - sourceRowCount] ?? null;
}

function aggregateRowIndex(row) {
  return row >= sourceRowCount ? row - sourceRowCount : -1;
}

function syncTotalRows() {
  totalRows = sourceRowCount + aggregateRows.length;
  document.body.dataset.aggregateRows = String(aggregateRows.length);
}

function sourceColFor(col) {
  return columns[col]?.sourceCol ?? col;
}

function sourceColForPasteTarget(col) {
  if (col < columns.length) return sourceColFor(col);
  const maxExistingSourceCol = Math.max(-1, ...allColumns.map((column) => column.sourceCol));
  return maxExistingSourceCol + (col - columns.length) + 1;
}

function visibleColForSource(sourceCol) {
  return columns.findIndex((column) => column.sourceCol === sourceCol);
}

function columnNameForSource(sourceCol) {
  return allColumns.find((column) => column.sourceCol === sourceCol)?.name ?? `Column ${sourceCol + 1}`;
}

function syncHiddenColumnControls() {
  const hidden = Array.from(hiddenSourceColumns).sort((a, b) => a - b);
  const count = hidden.length;
  const label = tf("inspector.hiddenCount", { count: formatCount(documentId ? count : 0) });
  hiddenColumnSummary.textContent = label;
  hiddenColumnSummary.title = hidden.map(columnNameForSource).join(", ");
  showHiddenColumnsButton.disabled = !documentId || count === 0;
  columnShowAll.disabled = !documentId || count === 0;
  document.body.dataset.hiddenColumns = hidden.join(",");
  document.body.dataset.hiddenColumnCount = documentId ? String(count) : "0";
  document.body.dataset.hiddenColumnsKey = documentId ? hiddenColumnsKey() : "";
  document.body.dataset.hiddenColumnsPersisted = hidden.join(",");
}

function setStructureClipboard(kind, sources, cut = false) {
  const normalizedSources = (Array.isArray(sources) ? sources : [sources])
    .filter((source) => Number.isInteger(source));
  structureClipboard = { documentId, kind, source: normalizedSources[0], sources: normalizedSources, cut };
  document.body.dataset.structureClipboard = `${kind}:${cut ? "cut" : "copy"}:${normalizedSources.join(",")}`;
  updateCommandState();
}

function clearStructureClipboard() {
  structureClipboard = null;
  document.body.dataset.structureClipboard = "";
  updateCommandState();
}

function structureClipboardFor(kind) {
  if (!structureClipboard || structureClipboard.documentId !== documentId || structureClipboard.kind !== kind) {
    return null;
  }
  return structureClipboard;
}

function applyHiddenColumns() {
  columns = allColumns.filter((column) => !hiddenSourceColumns.has(column.sourceCol));
  syncHiddenColumnControls();
}

function draw() {
  workbench.sync({ hasDocument: Boolean(documentId), mode: viewMode });
  if (viewMode !== "grid") {
    updateCommandState();
    syncAppTitle();
    return;
  }
  const { width, height } = syncCanvasSize();
  ctx.font = gridBodyFont();
  rowNumberWidth = Math.max(58, Math.ceil(ctx.measureText(String(Math.max(1, totalRows))).width) + 24);
  ctx.clearRect(0, 0, width, height);
  headerCtx.clearRect(0, 0, width, headerHeight);

  ctx.fillStyle = themeColors.gridBg;
  ctx.fillRect(0, 0, width, height);

  drawRows(width, height);
  drawBodySeparators(width, height);
  drawSelection();
  drawRowReorderPreview(width, height);
  drawHeaders(headerCtx, width);
  workbench.syncScroll({ x: scrollX, y: scrollY, maxX: maxHorizontalScroll(), maxY: maxVerticalScroll() });

  const dirtyLabel = dirty ? t("workbench.status.dirtySuffix") : "";
  const aggregateStats = currentSelectionAggregateStats();
  const modeLabel = readOnly ? t("workbench.status.readOnlySuffix") : "";
  const externalLabel = externalFileChanged ? t("workbench.status.externalSuffix") : "";
  const rowsLabel = largeReadRowsLabel();
  const columnsLabel = tf("workbench.columnCount", { columns: columns.length });
  document.body.dataset.selectionRange = documentId ? selectionSummary() : "";
  document.body.dataset.columnWidths = columns.map((column) => Math.round(column.width)).join(",");
  document.body.dataset.gridHeaderHeight = String(headerHeight);
  document.body.dataset.gridHeaderLayer = `${headerCanvas.clientHeight}:${headerCanvas.height}`;
  queueScrollPositionSave();
  copyHeadersToggle.checked = includeHeadersInSelection;
  updateAggregateStatus(aggregateStats);
  status.textContent = documentId
    ? tf("workbench.status.compactSummary", { rows: rowsLabel, columns: columnsLabel, row: selected.row + 1, column: selected.col + 1, cells: selectionCellCount(), flags: `${dirtyLabel}${modeLabel}${externalLabel}` })
    : t("status.ready");
  status.title = metadata?.path || "";
  renderEditorGroups();
  syncAppTitle();
  updateFormatStatus();
  updateInspector();
  updateCommandState();
}

function renderEditorGroups() {
  if (!editorGroups) return;
  if (!editorGroupsSplit) {
    activeEditorGroup = "primary";
    currentEditorTabGroup = "primary";
  }
  syncEditorGroupActiveTabs();
  mountCurrentEditorTab();
  editorGroups.classList.toggle("split", editorGroupsSplit);
  editorGroups.dataset.orientation = editorGroupOrientation;
  editorGroups.setAttribute("aria-label", t("workbench.groupsAria"));
  secondaryEditorGroup.hidden = !editorGroupsSplit;
  primaryEditorGroup.classList.toggle("active", activeEditorGroup === "primary");
  secondaryEditorGroup.classList.toggle("active", editorGroupsSplit && activeEditorGroup === "secondary");
  primaryEditorGroup.setAttribute("aria-label", tf("workbench.groupAria", { number: editorGroupNumber("primary") }));
  secondaryEditorGroup.setAttribute("aria-label", tf("workbench.groupAria", { number: editorGroupNumber("secondary") }));
  const primaryInfo = editorGroupInfo("primary");
  const secondaryInfo = editorGroupInfo("secondary");
  const activeInfo = activeEditorGroup === "secondary" ? secondaryInfo : primaryInfo;
  const primaryHasTab = Boolean(primaryInfo.tab);
  const secondaryHasTab = editorGroupsSplit && Boolean(secondaryInfo.tab);
  primaryEditorGroup.classList.toggle("has-tab", primaryHasTab);
  secondaryEditorGroup.classList.toggle("has-tab", secondaryHasTab);
  primaryEditorGroupTitle.textContent = editorGroupTitle("primary", primaryInfo.viewLabel, primaryHasTab);
  primaryEditorGroupMeta.textContent = primaryHasTab ? primaryInfo.selectionLabel : editorGroupsSplit ? t("workbench.empty") : t("workbench.ready");
  secondaryEditorGroupTitle.textContent = editorGroupTitle("secondary", secondaryInfo.viewLabel, secondaryHasTab);
  secondaryEditorGroupMeta.textContent = secondaryHasTab ? secondaryInfo.selectionLabel : editorGroupsSplit ? t("workbench.empty") : primaryInfo.rowLabel;
  primaryEditorTab.hidden = !primaryHasTab;
  secondaryEditorTab.hidden = !secondaryHasTab;
  primaryEditorTab.textContent = primaryInfo.tabLabel;
  secondaryEditorTab.textContent = secondaryInfo.tabLabel;
  primaryEditorTab.title = primaryHasTab ? `${primaryInfo.fileLabel} · ${primaryInfo.selectionLabel}` : "";
  secondaryEditorTab.title = secondaryHasTab ? `${secondaryInfo.fileLabel} · ${secondaryInfo.selectionLabel}` : "";
  primaryEditorGroupEmpty.hidden = !editorGroupsSplit || primaryHasTab || !documentId;
  secondaryEditorGroupEmpty.hidden = !editorGroupsSplit || secondaryHasTab || !documentId;
  primaryEditorGroupEmpty.textContent = t("workbench.emptyGroup");
  secondaryEditorGroupEmpty.textContent = t("workbench.emptyGroup");
  secondaryEditorGroupPreview.hidden = !editorGroupsSplit || secondaryHasTab;
  secondaryEditorGroupFile.textContent = secondaryHasTab || !editorGroupsSplit ? secondaryInfo.fileLabel : t("workbench.emptyGroup");
  secondaryEditorGroupView.textContent = secondaryHasTab ? secondaryInfo.viewLabel : t("workbench.ready");
  secondaryEditorGroupSelection.textContent = secondaryHasTab ? secondaryInfo.selectionLabel : t("workbench.ready");
  document.body.dataset.editorGroupCount = editorGroupsSplit ? "2" : "1";
  document.body.dataset.editorGroupOrientation = editorGroupOrientation;
  document.body.dataset.activeEditorGroup = activeEditorGroup;
  document.body.dataset.currentEditorTabGroup = currentEditorTabGroup;
  document.body.dataset.editorGroupLayout = editorGroupLayoutSignature();
  const currentGroupInfo = editorGroupInfo(currentEditorTabGroup);
  document.body.dataset.editorTabLabel = documentId
    ? `${currentGroupInfo.fileLabel}|${viewModeLabel()}|${currentGroupInfo.selectionLabel}`
    : "";
  document.body.dataset.secondaryEditorGroup = editorGroupsSplit
    ? `${secondaryHasTab ? secondaryInfo.fileLabel : "Empty"}|${secondaryHasTab ? secondaryInfo.viewLabel : "Ready"}|${secondaryHasTab ? secondaryInfo.selectionLabel : "Ready"}`
    : "";
  document.body.dataset.editorGroupSwitch = activeInfo.tab
    ? `${activeEditorGroup}:${activeInfo.fileLabel}`
    : `${activeEditorGroup}:`;
  document.body.dataset.editorGroupStacks = editorGroupStackSignature();
  splitEditorButton.disabled = editorGroupsSplit;
  splitOrientationButton.disabled = !editorGroupsSplit;
  focusEditorGroupButton.disabled = !editorGroupsSplit;
  moveEditorTabButton.disabled = !editorGroupsSplit || !documentId;
  closeSplitEditorButton.disabled = !editorGroupsSplit;
}

function editorGroupNumber(group) {
  return group === "secondary" ? "2" : "1";
}

function editorGroupTitle(group, viewLabel, hasTab) {
  const number = editorGroupNumber(group);
  return hasTab
    ? tf("workbench.groupWithView", { number, view: viewLabel })
    : tf("workbench.group", { number });
}

function normalizeEditorGroup(group) {
  return editorGroupsSplit && group === "secondary" ? "secondary" : "primary";
}

function tabGroup(tab) {
  return editorGroupsSplit && tab?.group === "secondary" ? "secondary" : "primary";
}

function tabsForEditorGroup(group) {
  if (!editorGroupsSplit && group === "secondary") return [];
  const normalized = normalizeEditorGroup(group);
  return openFileTabs.filter((tab) => tabGroup(tab) === normalized);
}

function tabForEditorGroup(group) {
  const normalized = normalizeEditorGroup(group);
  const tabs = tabsForEditorGroup(normalized);
  if (!tabs.length) return null;
  const activeID = editorGroupActiveTabs[normalized];
  return tabs.find((tab) => tab.documentId && tab.documentId === activeID) || tabs[tabs.length - 1];
}

function currentOpenTargetGroup(options = {}) {
  return normalizeEditorGroup(options.group || activeEditorGroup || currentEditorTabGroup);
}

function syncEditorGroupActiveTabs() {
  if (!editorGroupsSplit) {
    currentEditorTabGroup = "primary";
    editorGroupActiveTabs.primary = documentId || editorGroupActiveTabs.primary || "";
    editorGroupActiveTabs.secondary = "";
    return;
  }
  if (documentId) {
    const currentTab = openFileTabs.find((tab) => tab.documentId === documentId);
    currentEditorTabGroup = tabGroup(currentTab || { group: currentEditorTabGroup });
    editorGroupActiveTabs[currentEditorTabGroup] = documentId;
  }
  for (const group of ["primary", "secondary"]) {
    const activeID = editorGroupActiveTabs[group];
    const activeStillValid = activeID && tabsForEditorGroup(group).some((tab) => tab.documentId === activeID);
    if (!activeStillValid) {
      editorGroupActiveTabs[group] = tabForEditorGroup(group)?.documentId || "";
    }
  }
}

function setOpenFileTabGroup(targetDocumentId, group) {
  const normalized = normalizeEditorGroup(group);
  openFileTabs = openFileTabs.map((tab) => (
    tab.documentId === targetDocumentId ? { ...tab, group: normalized } : tab
  ));
  if (targetDocumentId === documentId) currentEditorTabGroup = normalized;
  editorGroupActiveTabs[normalized] = targetDocumentId || editorGroupActiveTabs[normalized] || "";
}

function editorGroupInfo(group) {
  const normalized = normalizeEditorGroup(group);
  const tab = tabForEditorGroup(normalized);
  const isCurrent = Boolean(tab?.documentId && tab.documentId === documentId);
  const fileLabel = isCurrent
    ? tab?.name || activeFileEntry?.name || fileNameFromPath(metadata?.path || "") || t("workbench.noFileOpen")
    : tab?.name || t("workbench.noFileOpen");
  const viewLabel = isCurrent
    ? viewModeLabel()
    : viewModeLabel(tab?.viewState?.viewMode || "grid");
  const rowLabel = (isCurrent ? largeRead : tab?.largeRead)
    ? largeReadRowsLabel(isCurrent ? sourceRowCount : tab.rowCount, isCurrent ? largeRead : tab.largeRead,
      isCurrent ? largeView : largeViews.get(tab.documentId)?.status || null)
    : isCurrent
      ? tf("workbench.rowsColumns", { rows: sourceRowCount.toLocaleString(), columns: columns.length })
      : tf("workbench.rowCount", { rows: formatCount(tab?.rowCount || 0) });
  const selectionLabel = isCurrent
    ? tf("workbench.selectionCell", { row: selected.row + 1, column: columns[selected.col]?.name || t("workbench.columnFallback") })
    : tabSelectionLabel(tab);
  const tabLabel = tab ? `${fileLabel}${(isCurrent ? dirty : tab.dirty) ? " *" : ""}` : "";
  return { tab, fileLabel, viewLabel, rowLabel, selectionLabel, tabLabel };
}

function tabSelectionLabel(tab) {
  if (!tab?.viewState?.selected) return t("workbench.ready");
  const row = Math.max(0, Number(tab.viewState.selected.row) || 0) + 1;
  const col = Math.max(0, Number(tab.viewState.selected.col) || 0) + 1;
  return tf("workbench.selectionColumn", { row, column: col });
}

function editorGroupStackSignature() {
  const groupSignature = (group) => tabsForEditorGroup(group)
    .map((tab) => `${tab.documentId === editorGroupActiveTabs[group] ? "*" : ""}${tab.name}`)
    .join(",");
  return `primary:${groupSignature("primary")}|secondary:${groupSignature("secondary")}`;
}

function loadEditorGroupLayout() {
  try {
    const parsed = JSON.parse(localStorage.getItem(editorGroupLayoutStorageKey) || "{}");
    const split = Boolean(parsed?.split);
    const orientation = parsed?.orientation === "vertical" ? "vertical" : "horizontal";
    return {
      split,
      orientation,
      activeGroup: split && parsed?.activeGroup === "secondary" ? "secondary" : "primary",
      currentTabGroup: split && parsed?.currentTabGroup === "secondary" ? "secondary" : "primary",
    };
  } catch {
    return {
      split: false,
      orientation: "horizontal",
      activeGroup: "primary",
      currentTabGroup: "primary",
    };
  }
}

function saveEditorGroupLayout() {
  const layout = {
    split: editorGroupsSplit,
    orientation: editorGroupOrientation === "vertical" ? "vertical" : "horizontal",
    activeGroup: editorGroupsSplit && activeEditorGroup === "secondary" ? "secondary" : "primary",
    currentTabGroup: editorGroupsSplit && currentEditorTabGroup === "secondary" ? "secondary" : "primary",
    updatedAt: Date.now(),
  };
  try {
    localStorage.setItem(editorGroupLayoutStorageKey, JSON.stringify(layout));
    document.body.dataset.editorGroupLayoutSaved = editorGroupLayoutSignature(layout);
  } catch {
    status.textContent = t("workbench.status.layoutNotSaved");
  }
}

function editorGroupLayoutSignature(layout = {
  split: editorGroupsSplit,
  orientation: editorGroupOrientation,
  activeGroup: activeEditorGroup,
  currentTabGroup: currentEditorTabGroup,
}) {
  const split = layout.split ? "split" : "single";
  const orientation = layout.orientation === "vertical" ? "vertical" : "horizontal";
  const activeGroup = layout.split && layout.activeGroup === "secondary" ? "secondary" : "primary";
  const currentTabGroup = layout.split && layout.currentTabGroup === "secondary" ? "secondary" : "primary";
  return `${split}:${orientation}:${activeGroup}:${currentTabGroup}`;
}

function editorGroupBody(group) {
  return group === "secondary" ? secondaryEditorGroupBody : primaryEditorGroupBody;
}

function mountCurrentEditorTab() {
  const targetBody = editorGroupBody(currentEditorTabGroup);
  if (!targetBody || gridFrame.parentElement === targetBody) return;
  targetBody.appendChild(gridFrame);
}

function viewModeLabel(mode = viewMode) {
  switch (mode) {
    case "sql":
      return t("workbench.view.sql");
    case "diff":
      return t("workbench.view.diff");
    case "profile":
      return t("workbench.view.profile");
    case "settings":
      return t("workbench.view.settings");
    default:
      return t("workbench.view.grid");
  }
}

function syncAppTitle() {
  const fileLabel = activeFileEntry?.name || fileNameFromPath(metadata?.path || "") || "";
  const dirtyLabel = dirty ? " *" : "";
  const surfaceLabel = documentId || viewMode !== "grid" ? viewModeLabel(viewMode) : "";
  const parts = [
    fileLabel ? `${fileLabel}${dirtyLabel}` : "",
    surfaceLabel,
    "opencsv",
  ].filter(Boolean);
  const title = parts.join(" - ");
  document.title = title;
  document.body.dataset.appTitle = title;
  document.body.dataset.appTitleFile = fileLabel;
  document.body.dataset.appTitleDirty = dirty ? "true" : "false";
  document.body.dataset.appTitleSurface = surfaceLabel;
}

function splitEditorGroup() {
  if (editorGroupsSplit) return;
  editorGroupsSplit = true;
  if (documentId) {
    currentEditorTabGroup = "secondary";
    setOpenFileTabGroup(documentId, "secondary");
  }
  editorGroupActiveTabs.primary = tabForEditorGroup("primary")?.documentId || "";
  editorGroupActiveTabs.secondary = documentId || editorGroupActiveTabs.secondary || "";
  activeEditorGroup = documentId ? currentEditorTabGroup : "secondary";
  renderEditorGroups();
  renderFileList();
  saveEditorGroupLayout();
  void focusEditorGroup(activeEditorGroup, { activateTab: false });
  resize();
  status.textContent = t("workbench.status.splitOpened");
}

function closeSplitEditorGroup() {
  if (!editorGroupsSplit) return;
  openFileTabs = openFileTabs.map((tab) => ({ ...tab, group: "primary" }));
  editorGroupActiveTabs = { primary: documentId || editorGroupActiveTabs.primary || "", secondary: "" };
  currentEditorTabGroup = "primary";
  editorGroupsSplit = false;
  activeEditorGroup = "primary";
  renderEditorGroups();
  renderFileList();
  saveEditorGroupLayout();
  void focusEditorGroup("primary", { activateTab: false });
  resize();
  status.textContent = t("workbench.status.splitClosed");
}

function toggleSplitOrientation() {
  if (!editorGroupsSplit) return;
  editorGroupOrientation = editorGroupOrientation === "horizontal" ? "vertical" : "horizontal";
  renderEditorGroups();
  saveEditorGroupLayout();
  resize();
  status.textContent = tf("workbench.status.layout", { orientation: t(`workbench.orientation.${editorGroupOrientation}`) });
}

async function focusNextEditorGroup() {
  if (!editorGroupsSplit) return;
  await focusEditorGroup(activeEditorGroup === "primary" ? "secondary" : "primary");
}

function moveCurrentTabToOtherGroup() {
  const targetGroup = currentEditorTabGroup === "primary" ? "secondary" : "primary";
  moveCurrentTabToGroup(targetGroup, "command");
}

async function moveEditorGroupTabToGroup(sourceGroup, targetGroup, source = "command") {
  const sourceTab = tabForEditorGroup(sourceGroup);
  if (!sourceTab?.documentId) {
    status.textContent = tf("workbench.status.noTabInGroup", { group: editorGroupNumber(sourceGroup) });
    return;
  }
  if (sourceTab.documentId !== documentId) {
    await switchOpenFileTab(sourceTab.documentId, { group: sourceGroup });
  }
  moveCurrentTabToGroup(targetGroup, source);
}

function moveCurrentTabToGroup(group, source = "command") {
  if (!documentId) {
    status.textContent = t("workbench.status.noDocumentTab");
    return;
  }
  if (group === "secondary" && !editorGroupsSplit) {
    editorGroupsSplit = true;
  }
  if (group !== "secondary") group = "primary";
  if (currentEditorTabGroup === group) {
    void focusEditorGroup(group);
    status.textContent = tf("workbench.status.alreadyInGroup", { group: editorGroupNumber(group) });
    return;
  }
  const previousGroup = currentEditorTabGroup;
  setOpenFileTabGroup(documentId, group);
  editorGroupActiveTabs[group] = documentId;
  editorGroupActiveTabs[previousGroup] = tabForEditorGroup(previousGroup)?.documentId || "";
  currentEditorTabGroup = group;
  activeEditorGroup = group;
  renderEditorGroups();
  renderFileList();
  saveEditorGroupLayout();
  resize();
  void focusEditorGroup(group, { activateTab: false });
  const fileLabel = activeFileEntry?.name || fileNameFromPath(metadata?.path || "") || t("workbench.currentTab");
  document.body.dataset.editorTabMove = `${previousGroup}->${group}:${selectionSummary()}`;
  document.body.dataset.editorTabMoveSource = source;
  status.textContent = tf("workbench.status.movedToGroup", { name: fileLabel, group: editorGroupNumber(group) });
}

async function focusEditorGroup(group, options = {}) {
  activeEditorGroup = editorGroupsSplit && group === "secondary" ? "secondary" : "primary";
  const targetTab = tabForEditorGroup(activeEditorGroup);
  if (options.activateTab !== false && targetTab?.documentId && targetTab.documentId !== documentId) {
    await switchOpenFileTab(targetTab.documentId, { group: activeEditorGroup });
  }
  renderEditorGroups();
  const focusedTab = tabForEditorGroup(activeEditorGroup);
  document.body.dataset.editorGroupSwitch = focusedTab?.documentId
    ? `${activeEditorGroup}:${focusedTab.name}`
    : `${activeEditorGroup}:`;
  saveEditorGroupLayout();
  const activeGroupHasTab = currentEditorTabGroup === activeEditorGroup;
  if (activeGroupHasTab && viewMode === "grid") {
    canvas.focus();
  } else if (activeGroupHasTab && viewMode === "sql") {
    sqlInput.focus();
  } else if (activeGroupHasTab && viewMode === "profile") {
    profilePanel.focus();
  } else if (activeGroupHasTab && viewMode === "settings") {
    settingsSearch.focus();
  } else if (activeEditorGroup === "secondary") {
    secondaryEditorGroup.focus();
  } else {
    primaryEditorGroup.focus();
  }
  status.textContent = tf("workbench.status.focusedGroup", { group: editorGroupNumber(activeEditorGroup) });
}

function editorTabDragStart(event) {
  if (!documentId) {
    event.preventDefault();
    return;
  }
  closeGridContextMenu();
  const dragGroup = event.currentTarget === secondaryEditorTab ? "secondary" : "primary";
  event.dataTransfer.effectAllowed = "move";
  event.dataTransfer.setData("text/opencsv-editor-tab", dragGroup);
  event.dataTransfer.setData("text/plain", activeFileEntry?.name || fileNameFromPath(metadata?.path || "") || "opencsv tab");
  document.body.dataset.editorTabDrag = dragGroup;
}

function editorGroupDragOver(event) {
  if (!editorGroupsSplit || !documentId) return;
  if (!Array.from(event.dataTransfer.types).includes("text/opencsv-editor-tab")) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = "move";
  event.currentTarget.classList.add("drop-target");
}

function editorGroupDragLeave(event) {
  event.currentTarget.classList.remove("drop-target");
}

function clearEditorTabDropTargets() {
  primaryEditorGroup.classList.remove("drop-target");
  secondaryEditorGroup.classList.remove("drop-target");
}

function editorGroupDrop(event) {
  if (!editorGroupsSplit || !documentId) return;
  const sourceGroup = event.dataTransfer.getData("text/opencsv-editor-tab");
  if (!sourceGroup) return;
  event.preventDefault();
  const targetGroup = event.currentTarget.dataset.groupId === "secondary" ? "secondary" : "primary";
  clearEditorTabDropTargets();
  void moveEditorGroupTabToGroup(sourceGroup, targetGroup, "drop");
}

function editorTabDragEnd() {
  clearEditorTabDropTargets();
  document.body.dataset.editorTabDrag = "";
}

function editorTabPointerDown(event) {
  if (event.button !== 0 || !documentId) return;
  pendingEditorTabDrag = {
    sourceGroup: event.currentTarget === secondaryEditorTab ? "secondary" : "primary",
    startX: event.clientX,
    startY: event.clientY,
    dragging: false,
  };
}

function editorGroupAtPoint(x, y) {
  const group = document.elementFromPoint(x, y)?.closest(".editor-group")?.dataset.groupId;
  if (group === "secondary") return "secondary";
  if (group === "primary") return "primary";
  return null;
}

function editorTabPointerMove(event) {
  if (!pendingEditorTabDrag || !editorGroupsSplit) return;
  const deltaX = event.clientX - pendingEditorTabDrag.startX;
  const deltaY = event.clientY - pendingEditorTabDrag.startY;
  if (!pendingEditorTabDrag.dragging && Math.hypot(deltaX, deltaY) < 8) return;
  pendingEditorTabDrag.dragging = true;
  document.body.dataset.editorTabDrag = pendingEditorTabDrag.sourceGroup;
  clearEditorTabDropTargets();
  const targetGroup = editorGroupAtPoint(event.clientX, event.clientY);
  if (targetGroup) (targetGroup === "secondary" ? secondaryEditorGroup : primaryEditorGroup).classList.add("drop-target");
  event.preventDefault();
}

function editorTabPointerUp(event) {
  if (!pendingEditorTabDrag) return;
  const dragState = pendingEditorTabDrag;
  pendingEditorTabDrag = null;
  clearEditorTabDropTargets();
  document.body.dataset.editorTabDrag = "";
  if (!dragState.dragging || !editorGroupsSplit || !documentId) return;
  const targetGroup = editorGroupAtPoint(event.clientX, event.clientY);
  if (!targetGroup) return;
  void moveEditorGroupTabToGroup(dragState.sourceGroup, targetGroup, "drop");
}

function openEditorTabContextMenu(event) {
  event.preventDefault();
  if (!documentId) return;
  closeColumnMenu();
  const currentGroup = event.currentTarget === secondaryEditorTab ? "secondary" : "primary";
  void focusEditorGroup(currentGroup);
  const targetGroup = currentGroup === "primary" ? "secondary" : "primary";
  const heading = document.createElement("strong");
  heading.textContent = t("workbench.editorTab");
  gridContextMenu.replaceChildren(heading);
  const addItem = (label, action, options = {}) => {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    button.disabled = Boolean(options.disabled);
    button.addEventListener("click", () => {
      closeGridContextMenu();
      void action();
    });
    gridContextMenu.append(button);
  };
  addItem(tf("workbench.moveToGroup", { number: editorGroupNumber(targetGroup) }), () => moveEditorGroupTabToGroup(currentGroup, targetGroup, "context"), {
    disabled: !editorGroupsSplit,
  });
  addItem(t("workbench.focusNextGroup"), () => focusNextEditorGroup(), { disabled: !editorGroupsSplit });
  gridContextMenu.hidden = false;
  const menuRect = gridContextMenu.getBoundingClientRect();
  const left = Math.min(event.clientX, window.innerWidth - menuRect.width - 8);
  const top = Math.min(event.clientY, window.innerHeight - menuRect.height - 8);
  gridContextMenu.style.left = `${Math.max(8, left)}px`;
  gridContextMenu.style.top = `${Math.max(8, top)}px`;
  gridContextMenu.dataset.target = "editor-tab";
  document.body.dataset.gridContextTarget = "editor-tab";
}

function setViewMode(mode) {
  if (largeRead && ["sql", "profile", "diff"].includes(mode) && !ensureWholeDocumentAccess()) return;
  closeColumnMenu();
  closeGridContextMenu();
  viewMode = mode;
  workbench.sync({ hasDocument: Boolean(documentId), mode });
  gridFrame.classList.toggle("sql-mode", mode === "sql");
  gridFrame.classList.toggle("diff-mode", mode === "diff");
  gridFrame.classList.toggle("profile-mode", mode === "profile");
  gridFrame.classList.toggle("settings-mode", mode === "settings");
  sqlPanel.hidden = mode !== "sql";
  diffPanel.hidden = mode !== "diff";
  profilePanel.hidden = mode !== "profile";
  settingsPanel.hidden = mode !== "settings";
  gridTabButton.classList.toggle("active", mode === "grid");
  sqlTabButton.classList.toggle("active", mode === "sql");
  profileTabButton.classList.toggle("active", mode === "profile");
  settingsTabButton.classList.toggle("active", mode === "settings");
  syncStatusbarSurface(mode);
  renderEditorGroups();
  if (mode === "grid") {
    resize();
    canvas.focus();
  } else if (mode === "sql") {
    sqlInput.focus();
  } else if (mode === "diff") {
    leftDiffPath.focus();
  } else if (mode === "profile") {
    profilePanel.focus();
  } else {
    renderSettingsPanel();
    settingsSearch.focus();
  }
  updateCommandState();
  syncAppTitle();
}

function syncStatusbarSurface(mode = viewMode) {
  if (!statusbar) return;
  statusbar.hidden = false;
  const surface = mode === "grid" ? "grid" : "non-grid";
  statusbar.dataset.viewMode = mode;
  statusbar.dataset.editorSurface = surface;
  statusbar.setAttribute("aria-label", tf("workbench.statusAria", { view: viewModeLabel(mode) }));
  document.body.dataset.statusbarView = mode;
  document.body.dataset.statusbarSurface = surface;
  document.body.dataset.statusbarVisible = String(!statusbar.hidden);
}

function syncPlatformDialogButtonOrder() {
  const platform = platformDialogButtonOrder();
  const confirmLeft = platform === "windows";
  const orderName = confirmLeft ? "confirm-left" : "confirm-right";
  let actionCount = 0;
  for (const actions of document.querySelectorAll("[data-dialog-actions]")) {
    actionCount++;
    actions.dataset.dialogButtonOrder = orderName;
    for (const button of actions.querySelectorAll("button")) {
      const role = button.dataset.dialogRole || "secondary";
      button.style.order = String(dialogButtonOrderValue(role, confirmLeft));
    }
  }
  document.body.dataset.dialogButtonPlatform = platform;
  document.body.dataset.dialogButtonOrder = orderName;
  document.body.dataset.dialogActionCount = String(actionCount);
}

function platformDialogButtonOrder() {
  const params = new URLSearchParams(window.location.search);
  const override = params.get("dialogPlatform") || params.get("dialog-platform") || "";
  const platform = String(
    override ||
    navigator.userAgentData?.platform ||
    navigator.platform ||
    navigator.userAgent ||
    "",
  ).toLowerCase();
  return platform.startsWith("win") || platform.includes("windows") ? "windows" : "standard";
}

function dialogButtonOrderValue(role, confirmLeft) {
  if (role === "confirm") return confirmLeft ? 0 : 2;
  if (role === "cancel") return confirmLeft ? 2 : 0;
  return 1;
}

async function loadCommandRegistry() {
  try {
    const response = await fetch("/api/commands");
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error ?? "commands failed");
    commandsById = new Map((payload.commands ?? []).map((command) => [command.id, command]));
    customShortcuts = loadCustomShortcuts();
    for (const commandID of customShortcuts.keys()) {
      if (!commandsById.has(commandID)) customShortcuts.delete(commandID);
    }
    applyCommandMetadata();
    updateCommandState();
  } catch (error) {
    status.textContent = localizedCommandStatus("loadFailed", { message: error.message });
  }
}

function applyCommandMetadata() {
  for (const button of commandButtons) {
    const command = commandsById.get(button.dataset.command);
    if (!command) continue;
    const shortcut = effectiveShortcut(command);
    button.title = shortcut
      ? `${localizedCommandDescription(command)} (${shortcut})`
      : localizedCommandDescription(command);
    if (button.dataset.command === "edit.replaceAll") {
      button.textContent = t("edit.all");
    } else if (button.dataset.command === "command.palette") {
      button.textContent = t("nav.command");
    } else if (button.dataset.command === "workbench.splitEditor") {
      button.textContent = t("workbench.split");
    } else if (button.dataset.command === "workbench.toggleSplitOrientation") {
      button.textContent = t("workbench.orientation");
    } else if (button.dataset.command === "workbench.focusNextGroup") {
      button.textContent = t("workbench.focus");
    } else if (button.dataset.command === "workbench.moveTabToOtherGroup") {
      button.textContent = t("workbench.move");
    } else if (button.dataset.command === "workbench.closeSplitEditor") {
      button.textContent = t("workbench.close");
    } else if (button.dataset.command === "file.toggleReadOnly") {
      button.textContent = t("file.readOnly");
    } else if (button.dataset.command === "diff.open") {
      button.textContent = t("diff.compare");
    } else if (button.dataset.command === "file.exportView") {
      button.textContent = t("file.export");
    } else if (button.dataset.command === "file.exportXlsx") {
      button.textContent = "XLSX";
    } else if (button.dataset.command === "file.restoreBackup") {
      button.textContent = t("file.restore");
    } else if (button.dataset.command === "edit.copySelectedFormat") {
      button.textContent = t("edit.copy");
    } else if (button.dataset.command === "edit.replacePreview") {
      button.textContent = t("edit.preview");
    } else if (button.dataset.command === "view.filterBuilder") {
      button.textContent = t("view.builder");
    } else if (button.dataset.command === "format.savePreset") {
      button.textContent = t("settings.formats.savePreset");
    } else if (button.dataset.command === "format.applyPreset") {
      button.textContent = t("settings.formats.applyPreset");
    } else if (button.dataset.command === "format.saveRule") {
      button.textContent = t("settings.formats.saveRule");
    } else if (button.dataset.command === "format.applyDelimiter") {
      button.textContent = t("settings.policy.applyDelimiter");
    } else if (button.dataset.command === "format.applyEncoding") {
      button.textContent = t("settings.policy.applyEncoding");
    } else if (button.dataset.command === "format.applyLineEnding") {
      button.textContent = t("settings.policy.applyLineEnding");
    } else if (button.dataset.command === "format.applyQuotePolicy") {
      button.textContent = t("settings.quotes.apply");
    } else if (button.dataset.command === "format.exportQuoteRules") {
      button.textContent = t("settings.quotes.export");
    } else if (button.dataset.command === "format.importQuoteRules") {
      button.textContent = t("settings.quotes.import");
    } else if (button.dataset.command === "format.toggleCellQuote") {
      button.textContent = t("inspector.toggleQuote");
    } else if (button.dataset.command === "column.showAll") {
      button.textContent = t("column.showAllShort");
    } else if (button.dataset.command === "sql.copyResultCsv") {
      button.textContent = `${t("sql.copy")} CSV`;
    } else if (button.dataset.command === "sql.exportResultCsv") {
      button.textContent = `${t("sql.export")} CSV`;
    } else if (button.dataset.command === "selection.cycleAggregate") {
      updateAggregateStatus(selectionAggregateStats());
    } else if (button.dataset.command === "settings.exportShortcuts") {
      button.textContent = t("shortcut.export");
    } else if (button.dataset.command === "settings.importShortcuts") {
      button.textContent = t("shortcut.import");
    } else if (button.dataset.command === "settings.checkForUpdates") {
      button.textContent = t("settings.checkNow");
    } else if (button.dataset.command === "view.exportSavedSets") {
      button.textContent = t("settings.savedViews.export");
    } else if (button.dataset.command === "view.importSavedSets") {
      button.textContent = t("settings.savedViews.import");
    } else if (button.dataset.command !== "view.sql" && button.dataset.command !== "view.profile") {
      button.textContent = localizedCommandTitle(command).replace("Replace All", t("edit.all"));
    }
  }
  applyLocaleStrings();
}

function updateCommandState() {
  const hasDocument = Boolean(documentId);
  for (const button of commandButtons) {
    const command = commandsById.get(button.dataset.command);
    if (!command) continue;
    const disabled = isCommandDisabled(command);
    button.disabled = disabled;
    button.setAttribute("aria-disabled", String(disabled));
  }
  readOnlyButton.classList.toggle("active", readOnly);
  readOnlyButton.setAttribute("aria-pressed", String(readOnly));
  sqlTabButton.disabled = Boolean(largeRead) || !hasDocument || commandsById.get("view.sql")?.implemented === false;
  profileTabButton.disabled = Boolean(largeRead) || !hasDocument || commandsById.get("view.profile")?.implemented === false;
  if (!hasDocument) {
    findPrevButton.disabled = true;
    findNextButton.disabled = true;
  }
  copyFormatSelect.disabled = !hasDocument;
  copyHeadersToggle.disabled = !hasDocument;
  formatPresetSelect.disabled = !hasDocument || formatPresets().length === 0;
  saveFormatPresetButton.disabled = !hasDocument;
  applyFormatPresetButton.disabled = !hasDocument || readOnly || !formatPresetSelect.value;
  formatRuleInput.disabled = !hasDocument;
  saveFormatRuleButton.disabled = !hasDocument;
  delimiterSelect.disabled = !hasDocument || readOnly;
  delimiterCustomInput.disabled = !hasDocument || readOnly || delimiterSelect.value !== "custom";
  applyDelimiterButton.disabled = !hasDocument || readOnly;
  encodingSelect.disabled = !hasDocument || readOnly;
  applyEncodingButton.disabled = !hasDocument || readOnly;
  quoteModeSelect.disabled = !hasDocument;
  quoteCharSelect.disabled = !hasDocument;
  quoteEscapeSelect.disabled = !hasDocument;
  applyQuotePolicyButton.disabled = !hasDocument || readOnly;
  lineEndingSelect.disabled = !hasDocument || readOnly;
  applyLineEndingButton.disabled = !hasDocument || readOnly;
  if (workbookSheetSelect) {
    workbookSheetSelect.disabled = !canSwitchWorkbookSheet();
  }
  quoteHeaderRuleToggle.disabled = !hasDocument || readOnly;
  quoteBodyRuleToggle.disabled = !hasDocument || readOnly;
  quoteColumnRuleToggle.disabled = !hasDocument || readOnly || columns.length === 0;
  toggleCellQuoteButton.disabled = !hasDocument || readOnly || sourceRowCount <= 0;
  if (largeRead) {
    recentFilterSelect.disabled = Boolean(largeReadControl) || largeRead.state === "stale";
    quoteModeSelect.disabled = true;
    quoteCharSelect.disabled = true;
    quoteEscapeSelect.disabled = true;
  } else {
    recentFilterSelect.disabled = !hasDocument;
  }
  syncLargeReadUI();
}

function isCommandDisabled(command) {
  if (command.id === "view.saveCombined" && !canSaveCombinedView()) return true;
  if (largeRead && largeReadCommandBlocked(command.id)) return true;
  const hasDocument = Boolean(documentId);
  const needsSQLResult = sqlResultCommandIDs.has(command.id);
  const needsSQLTarget = sqlResultTargetCommandIDs.has(command.id);
  const needsSQLSelection = sqlResultSelectionCommandIDs.has(command.id);
  const needsActiveFilter =
    command.id === "view.saveFilter" ||
    command.id === "view.openFilterInSQL";
  const needsBuilderFilter = command.id === "view.editFilterBuilder";
  const needsConditionBuilder =
    command.id === "condition.addRow" ||
    command.id === "condition.useTemplate" ||
    command.id === "condition.preview" ||
    command.id === "condition.apply" ||
    command.id === "condition.groupAll" ||
    command.id === "condition.allAnd" ||
    command.id === "condition.allOr" ||
    command.id === "condition.balanceGroups" ||
    command.id === "condition.clearGroups";
  const needsConditionTemplate = command.id === "condition.useTemplate";
  const needsConditionBuilderRows =
    command.id === "condition.groupAll" ||
    command.id === "condition.allAnd" ||
    command.id === "condition.allOr";
  const needsConditionBuilderGroups =
    command.id === "condition.balanceGroups" ||
    command.id === "condition.clearGroups";
  const needsConditionRow =
    command.id === "condition.moveRowUp" ||
    command.id === "condition.moveRowDown" ||
    command.id === "condition.duplicateRow" ||
    command.id === "condition.groupRow" ||
    command.id === "condition.ungroupRow" ||
    command.id === "condition.removeRow";
  const needsConditionRowMoveDown = command.id === "condition.moveRowDown";
  const needsConditionRowUngroup = command.id === "condition.ungroupRow";
  const needsMultiSort = command.id === "view.removeLastSortKey";
  const needsCellLink = command.id === "cell.openLink";
  const needsColumnTextTransform = columnTextTransformCommands.has(command.id);
  const needsColumnAction = needsColumnTextTransform || columnSortCommands.has(command.id) || columnFilterCommands.has(command.id);
  const needsAggregate =
    command.id === "selection.copyAggregate" ||
    command.id === "selection.cycleAggregate" ||
    command.id === "selection.insertAggregateRow" ||
    aggregateRowCommandMetrics.has(command.id);
  const needsColumn = command.id === "format.toggleColumnQuote" || needsColumnAction;
  const needsBodyRow = command.id === "row.cut" || command.id === "row.paste" || command.id === "row.pasteBelow";
  const needsMappedRows = command.id === "row.showAll";
  const needsVisibleColumn = command.id === "column.cut" || command.id === "column.paste" || command.id === "column.pasteRight";
  const needsHiddenColumn = command.id === "column.showAll";
  const needsRowClipboard = command.id === "row.paste" || command.id === "row.pasteBelow";
  const needsColumnClipboard = command.id === "column.paste" || command.id === "column.pasteRight";
  const needsUpdateChecksEnabled = command.id === "settings.checkForUpdates";
  const needsWorkbookSheet = command.id === "format.switchWorksheet";
  const needsProfileIdle = command.id === "profile.run";
  const needsProfileCancel = command.id === "profile.cancel";
  const needsProfileSchemaText = command.id === "profile.saveSchema";
  const needsProfileSchemaReset = command.id === "profile.resetSchema";
  const needsSavedProfileSchema =
    command.id === "profile.applySavedSchema" ||
    command.id === "profile.deleteSavedSchema";
  const needsProfileSchemaExport = command.id === "profile.exportSchemas";
  const needsProfileSchemaImportText = command.id === "profile.applySchemaImport";
  const needsProfileRuleSelection =
    command.id === "profile.editRule" ||
    command.id === "profile.duplicateRule" ||
    command.id === "profile.removeRule";
  const needsProfileRuleMoveUp = command.id === "profile.moveRuleUp";
  const needsProfileRuleMoveDown = command.id === "profile.moveRuleDown";
  const createsSplitGroup = command.id === "workbench.splitEditor";
  const needsSplitGroup =
    command.id === "workbench.closeSplitEditor" ||
    command.id === "workbench.focusNextGroup" ||
    command.id === "workbench.moveTabToOtherGroup" ||
    command.id === "workbench.toggleSplitOrientation";
  const writeBlocked =
    readOnly &&
    (
      command.id === "file.save" ||
      command.id === "file.saveAs" ||
      command.id === "file.restoreBackup" ||
      command.id === "edit.undo" ||
      command.id === "edit.redo" ||
      command.id === "edit.paste" ||
      command.id === "edit.replace" ||
      command.id === "edit.replaceAll" ||
      command.id === "row.insert" ||
      command.id === "row.delete" ||
      command.id === "row.cut" ||
      command.id === "row.paste" ||
      command.id === "row.pasteBelow" ||
      command.id === "row.hide" ||
      command.id === "row.moveUp" ||
      command.id === "row.moveDown" ||
      command.id === "column.insert" ||
      command.id === "column.delete" ||
      command.id === "column.cut" ||
      command.id === "column.paste" ||
      command.id === "column.pasteRight" ||
      command.id === "column.hide" ||
      command.id === "column.moveLeft" ||
      command.id === "column.moveRight" ||
      command.id === "table.transpose" ||
      command.id === "table.toggleHeaderRow" ||
      command.id === "table.dedupeRows" ||
      command.id === "table.dedupeColumns" ||
      command.id === "text.trim" ||
      command.id === "text.uppercase" ||
      command.id === "text.lowercase" ||
      command.id === "text.snakeCase" ||
      command.id === "text.kebabCase" ||
      command.id === "text.camelCase" ||
      command.id === "text.pascalCase" ||
      command.id === "text.titleCase" ||
      command.id === "text.fullWidth" ||
      command.id === "text.halfWidth" ||
      command.id === "text.normalizeNFC" ||
      command.id === "text.normalizeNFD" ||
      command.id === "text.normalizeNFKC" ||
      command.id === "text.normalizeNFKD" ||
      needsColumnTextTransform ||
      command.id === "cell.swap" ||
      command.id === "cell.swapUp" ||
      command.id === "cell.swapDown" ||
      command.id === "cell.swapLeft" ||
      command.id === "cell.swapRight" ||
      command.id === "cell.joinHorizontal" ||
      command.id === "cell.splitHorizontal" ||
      command.id === "cell.joinVertical" ||
      command.id === "cell.splitVertical" ||
      command.id === "cell.fillDown" ||
      command.id === "cell.fillRight" ||
      command.id === "cell.fillUp" ||
      command.id === "cell.fillLeft" ||
      command.id === "format.applyPreset" ||
      command.id === "format.applyDelimiter" ||
      command.id === "format.applyEncoding" ||
      command.id === "format.applyQuotePolicy" ||
      command.id === "format.applyLineEnding" ||
      command.id === "format.importQuoteRules" ||
      command.id === "format.toggleHeaderQuote" ||
      command.id === "format.toggleBodyQuote" ||
      command.id === "format.toggleColumnQuote" ||
      command.id === "format.toggleCellQuote" ||
      command.id === "format.quoteSelection" ||
      command.id === "format.noQuoteSelection" ||
      command.id === "format.clearSelectionQuote"
    );
  const needsSelectedCells =
    command.id === "format.quoteSelection" ||
    command.id === "format.noQuoteSelection" ||
    command.id === "format.clearSelectionQuote";
  return (
    command.implemented === false ||
    (command.requiresDocument && !hasDocument) ||
    (needsSQLResult && !sqlResultAvailable()) ||
    (needsSQLTarget && !sqlResultTargetForCommand()) ||
    (needsSQLSelection && !sqlSelectedResultMatrix(lastSQLResult)) ||
    (needsActiveFilter && !activeFilter) ||
    (needsBuilderFilter && normalizeConditionBuilderRows(activeFilter?.builderRows).length === 0) ||
    (needsConditionBuilder && !conditionBuilderOpen) ||
    (needsConditionTemplate && !conditionTemplateSelect.value) ||
    (needsConditionBuilderRows && conditionBuilderRowCount() < 2) ||
    (needsConditionBuilderGroups && conditionBuilderGroupTotal() === 0) ||
    (needsConditionRow && !activeConditionRowAvailable()) ||
    (needsConditionRowMoveDown && !activeConditionRowCanMoveDown()) ||
    (needsConditionRowUngroup && !activeConditionRowCanUngroup()) ||
    (needsMultiSort && sortKeys.length <= 1) ||
    (needsAggregate && currentSelectionAggregateStats().count <= 1) ||
    (needsColumn && columns.length === 0) ||
    (needsVisibleColumn && columns.length === 0) ||
    (needsMappedRows && !viewMapped) ||
    (needsHiddenColumn && hiddenSourceColumns.size === 0) ||
    (needsCellLink && !normalizeURL(valueAt(selected.row, selected.col))) ||
    (needsBodyRow && selected.row >= sourceRowCount) ||
    (needsRowClipboard && !structureClipboardFor("row")) ||
    (needsColumnClipboard && !structureClipboardFor("column")) ||
    (needsSelectedCells && selectionCellCount() === 0) ||
    (needsUpdateChecksEnabled && updateCheckMode === "off") ||
    (needsWorkbookSheet && !canSwitchWorkbookSheet()) ||
    (needsProfileIdle && profileLoading) ||
    (needsProfileCancel && !activeProfileController) ||
    (needsProfileSchemaText && !profileSchemaText.trim()) ||
    (needsProfileSchemaReset && !profileSchemaText.trim() && !localStorage.getItem(profileSchemaStorageKey)) ||
    (needsSavedProfileSchema && !savedProfileSchemasState.some((schema) => schema.id === savedProfileSchemaSelect.value)) ||
    (needsProfileSchemaExport && savedProfileSchemasState.length === 0) ||
    (needsProfileSchemaImportText && !profileSchemaImportText.value.trim()) ||
    (needsProfileRuleSelection && profileRuleCount() === 0) ||
    (needsProfileRuleMoveUp && !profileRuleCanMove(-1)) ||
    (needsProfileRuleMoveDown && !profileRuleCanMove(1)) ||
    (createsSplitGroup && editorGroupsSplit) ||
    (needsSplitGroup && !editorGroupsSplit) ||
    writeBlocked
  );
}

function sqlResultAvailable() {
  const columns = sqlResultColumns(lastSQLResult);
  return Boolean(lastSQLResult && (columns.length || lastSQLResult.rows?.length));
}

function updateInspector() {
  const selectedColumn = columns[selected.col]?.name ?? "";
  const profile = profileData?.columns?.[sourceColFor(selected.col)];
  columnName.textContent = selectedColumn || t("inspector.none");
  columnType.textContent = profile?.type ?? columns[selected.col]?.type ?? t("inspector.unknown");
  columnNulls.textContent = profile
    ? `${formatCount(profile.nulls)} (${formatPercent(profile.nullRatio)})`
    : t("inspector.unknown");
  columnDistinct.textContent = profile ? formatCount(profile.distinct) : t("inspector.unknown");
  cellQuote.textContent = documentId ? quoteLabel(valueAt(selected.row, selected.col), selected.row, selected.col) : t("inspector.unknown");
  formatSummary.textContent = metadata ? documentFormatDisplaySummary() : t("inspector.unknown");
  syncHiddenColumnControls();
  syncDelimiterControls();
  syncEncodingControls();
  syncQuotePolicyControls();
  syncLineEndingControls();
  syncCellValuePanel();
}

function updateFormatStatus() {
  if (!metadata) {
    encodingStatus.textContent = t("format.status.encoding");
    delimiterStatus.textContent = t("format.status.delimiter");
    quoteStatus.textContent = t("format.status.quoteMinimal");
    headerStatus.textContent = t("format.status.header");
    headerStatus.disabled = true;
    headerStatus.setAttribute("aria-pressed", "false");
    document.body.dataset.headerColumns = "";
    document.body.dataset.readOnly = "false";
    document.body.dataset.workbookSheet = "";
    document.body.dataset.workbookSheetCount = "";
    document.body.dataset.quoteMapTruncated = "";
    document.body.dataset.quoteMapDetected = "";
    document.body.dataset.quoteMapLimit = "";
    readOnlyStatus.textContent = t("format.status.editable");
    syncWorkbookSheetControls();
    syncExternalChangeControls(false);
    syncDelimiterControls();
    syncEncodingControls();
    syncLineEndingControls();
    return;
  }
  encodingStatus.textContent = encodingDisplayLabel();
  lineEndingStatus.textContent = lineEndingLabel();
  delimiterStatus.textContent = delimiterDisplayLabel(metadata.dialect);
  quoteStatus.textContent = quotePolicyDisplayLabel(metadata.dialect);
  headerStatus.textContent = headerModeDisplayLabel(metadata.dialect);
  headerStatus.disabled = !documentId || readOnly;
  headerStatus.setAttribute("aria-pressed", String(Boolean(metadata.dialect?.hasHeader)));
  document.body.dataset.headerColumns = String(headerColumnsValue(metadata.dialect));
  document.body.dataset.readOnly = readOnly ? "true" : "false";
  document.body.dataset.workbookSheet = metadata.workbook?.selectedSheetName || "";
  document.body.dataset.workbookSheetCount = String(metadata.workbook?.sheets?.length || "");
  document.body.dataset.quoteMapTruncated = metadata.dialect?.quoteMapTruncated ? "true" : "false";
  document.body.dataset.quoteMapDetected = metadata.dialect?.quoteMapDetected ? String(metadata.dialect.quoteMapDetected) : "";
  document.body.dataset.quoteMapLimit = metadata.dialect?.quoteMapLimit ? String(metadata.dialect.quoteMapLimit) : "";
  readOnlyStatus.textContent = largeRead ? t(metadata?.workbook?.mergedSheets?.length ? "large.mergedMode" : "large.mode") : readOnly ? t("format.status.readOnly") : t("format.status.editable");
  syncWorkbookSheetControls();
  syncExternalChangeControls();
  syncDelimiterControls();
  syncEncodingControls();
  syncQuotePolicyControls();
  syncLineEndingControls();
}

function syncExternalChangeControls(hasDocument = Boolean(metadata)) {
  const changed = Boolean(hasDocument && externalFileChanged);
  const conflict = Boolean(changed && dirty);
  document.body.dataset.externalFileChanged = String(changed);
  document.body.dataset.externalConflict = conflict ? "dirty" : changed ? "available" : "";
  externalStatus.textContent = changed ? t("format.status.changedOnDisk") : t("format.status.synced");
  externalStatus.disabled = !changed;
  externalStatus.title = changed
    ? conflict
      ? t("format.status.resolveExternal")
      : t("format.status.refreshExternal")
    : t("format.status.synced");
  if (!changed && externalChangePanel && !externalChangePanel.hidden) {
    closeExternalChangePanel();
  } else if (changed && externalChangePanel && !externalChangePanel.hidden) {
    updateExternalChangePanel();
  }
}

function encodingValue(info = metadata?.encoding) {
  const name = String(info?.name || "utf-8").toLowerCase();
  if (name === "utf8") return "utf-8";
  if (name === "utf8bom") return "utf-8-bom";
  if (name === "utf-16le" && info?.hasBom) return "utf-16le-bom";
  if (name === "utf-16be" && info?.hasBom) return "utf-16be-bom";
  return name;
}

function encodingLabel(info = metadata?.encoding) {
  const name = encodingValue(info);
  if (name === "utf-8-bom") return "UTF-8 BOM";
  if (name === "utf-8") return "UTF-8";
  if (name === "utf-16le-bom") return "UTF-16 LE BOM";
  if (name === "utf-16le") return info?.hasBom ? "UTF-16 LE BOM" : "UTF-16 LE";
  if (name === "utf-16be-bom") return "UTF-16 BE BOM";
  if (name === "utf-16be") return info?.hasBom ? "UTF-16 BE BOM" : "UTF-16 BE";
  if (name === "shift-jis") return "Shift-JIS";
  if (name === "windows-1252") return "Windows-1252";
  if (name === "legacy-single-byte") return "Legacy byte";
  return name.toUpperCase();
}

function delimiterLabel(dialect) {
  if (!dialect) return "Delimiter";
  const name = dialect.delimiterName || delimiterChar(dialect);
  if (name === "\t") return "Tab";
  return name.charAt(0).toUpperCase() + name.slice(1);
}

function delimiterChar(dialect = metadata?.dialect) {
  const raw = dialect?.delimiter;
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return String.fromCodePoint(raw);
  }
  if (typeof raw === "string" && raw.length > 0) return raw;
  return ",";
}

function delimiterOptionValue(dialect = metadata?.dialect) {
  const name = String(dialect?.delimiterName || "").trim().toLowerCase();
  const char = delimiterChar(dialect);
  if (name === "comma" || char === ",") return "comma";
  if (name === "tab" || name === "tsv" || char === "\t") return "tab";
  if (name === "semicolon" || char === ";") return "semicolon";
  if (name === "pipe" || char === "|") return "pipe";
  if (name === "space" || char === " ") return "space";
  return "custom";
}

function delimiterCustomValue(dialect = metadata?.dialect) {
  return delimiterOptionValue(dialect) === "custom" ? delimiterChar(dialect) : "";
}

function delimiterControlValue() {
  const option = delimiterSelect?.value || "comma";
  if (option === "custom") {
    const custom = delimiterCustomInput.value || ",";
    return { delimiter: Array.from(custom)[0] || ",", delimiterName: Array.from(custom)[0] || "," };
  }
  return normalizeDelimiterOverride(option);
}

function delimiterSettingsLabel(dialect = metadata?.dialect) {
  const option = delimiterOptionValue(dialect);
  if (option !== "custom") return t(`settings.formats.delimiter.${option}`);
  return delimiterLabel(dialect);
}

function delimiterDisplayLabel(dialect = metadata?.dialect) {
  if (localePreference === defaultLocale) return delimiterLabel(dialect);
  const option = delimiterOptionValue(dialect);
  if (option !== "custom") return t(`settings.formats.delimiter.${option}`);
  return tf("format.delimiter.custom", { delimiter: delimiterLabel(dialect) });
}

function encodingSettingsLabel(info = metadata?.encoding) {
  const value = encodingValue(info);
  if (value === "legacy-single-byte") return t("settings.formats.encoding.legacy");
  return encodingLabel(info);
}

function encodingDisplayLabel(info = metadata?.encoding) {
  return encodingSettingsLabel(info);
}

function lineEndingLabel(info = metadata?.lineEnding) {
  return (info?.name ?? "LF").toUpperCase();
}

function normalizeLineEndingName(value) {
  const raw = String(value || "lf").trim().toLowerCase();
  if (raw === "crlf" || raw === "windows" || raw === "\\r\\n" || raw === "\r\n") return "crlf";
  if (raw === "cr" || raw === "classic-mac" || raw === "classic mac" || raw === "\\r" || raw === "\r") return "cr";
  return "lf";
}

function lineEndingValue(info = metadata?.lineEnding) {
  return normalizeLineEndingName(info?.name);
}

function lineEndingSequence(value) {
  const normalized = normalizeLineEndingName(value);
  if (normalized === "crlf") return "\r\n";
  if (normalized === "cr") return "\r";
  return "\n";
}

function quoteModeValue(dialect = metadata?.dialect) {
  const raw = String(dialect?.quoteMode || "minimal").toLowerCase();
  return ["minimal", "always", "never", "manual"].includes(raw) ? raw : "minimal";
}

function quoteCharValue(dialect = metadata?.dialect) {
  const raw = dialect?.quoteChar;
  if (raw === "'" || raw === "single") return "single";
  if (raw === "" || raw === "none") return "none";
  return "double";
}

function quoteCharLiteral(dialect = metadata?.dialect) {
  return quoteCharValue(dialect) === "single" ? "'" : quoteCharValue(dialect) === "none" ? "" : '"';
}

function quoteCharLabel(dialect = metadata?.dialect) {
  const value = quoteCharValue(dialect);
  if (value === "single") return "single";
  if (value === "none") return "none";
  return "double";
}

function normalizeQuoteEscapeValue(value) {
  const raw = String(value || "double").toLowerCase().trim();
  return raw === "backslash" || raw === "slash" ? "backslash" : "double";
}

function quoteEscapeValue(dialect = metadata?.dialect) {
  return normalizeQuoteEscapeValue(dialect?.quoteEscape);
}

function quoteEscapeLabel(dialect = metadata?.dialect) {
  return `${quoteEscapeValue(dialect)} escape`;
}

function selectedQuotePolicySummary() {
  return quotePolicySettingsSummary(quoteModeSelect.value, quoteCharSelect.value, quoteEscapeSelect.value);
}

function quotePolicyOptionLabel(type, value) {
  return t(`settings.quotes.${type}.${value}`);
}

function quotePolicySettingsSummary(mode = quoteModeValue(), character = quoteCharValue(), escape = quoteEscapeValue()) {
  return tf("settings.quotes.summary", {
    mode: quotePolicyOptionLabel("mode", mode),
    character: quotePolicyOptionLabel("char", character),
    escape: quotePolicyOptionLabel("escape", escape),
  });
}

function quotePolicyLabel(dialect = metadata?.dialect) {
  const base = `Quote ${quoteModeValue(dialect)} ${quoteCharLabel(dialect)} ${quoteEscapeLabel(dialect)}`;
  const limit = quoteMapLimitLabel(dialect);
  return limit ? `${base} · ${limit}` : base;
}

function quotePolicyDisplayLabel(dialect = metadata?.dialect) {
  if (localePreference === defaultLocale) return quotePolicyLabel(dialect);
  const base = tf("format.quote.summary", {
    mode: quotePolicyOptionLabel("mode", quoteModeValue(dialect)),
    character: quotePolicyOptionLabel("char", quoteCharValue(dialect)),
    escape: quotePolicyOptionLabel("escape", quoteEscapeValue(dialect)),
  });
  const limit = quoteMapLimitDisplayLabel(dialect);
  return limit ? `${base} · ${limit}` : base;
}

function quoteMapLimitLabel(dialect = metadata?.dialect) {
  if (!dialect?.quoteMapTruncated) return "";
  const detected = Number.parseInt(dialect.quoteMapDetected, 10);
  const limit = Number.parseInt(dialect.quoteMapLimit, 10);
  if (Number.isInteger(detected) && Number.isInteger(limit) && detected > limit) {
    return `quote map limited ${formatCount(limit)} of ${formatCount(detected)}`;
  }
  if (Number.isInteger(limit) && limit > 0) return `quote map limited to ${formatCount(limit)}`;
  return "quote map limited";
}

function quoteMapLimitDisplayLabel(dialect = metadata?.dialect) {
  if (localePreference === defaultLocale) return quoteMapLimitLabel(dialect);
  if (!dialect?.quoteMapTruncated) return "";
  const detected = Number.parseInt(dialect.quoteMapDetected, 10);
  const limit = Number.parseInt(dialect.quoteMapLimit, 10);
  if (Number.isInteger(detected) && Number.isInteger(limit) && detected > limit) {
    return tf("format.quote.mapLimitedOf", { limit: formatCount(limit), detected: formatCount(detected) });
  }
  if (Number.isInteger(limit) && limit > 0) return tf("format.quote.mapLimitedTo", { limit: formatCount(limit) });
  return t("format.quote.mapLimited");
}

function headerColumnsValue(dialect = metadata?.dialect) {
  return normalizeHeaderColumns(dialect?.headerColumns);
}

function normalizeHeaderColumns(value) {
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
}

function headerModeLabel(dialect = metadata?.dialect) {
  const headerColumns = headerColumnsValue(dialect);
  const columnLabel = headerColumns === 1 ? "1 header col" : `${headerColumns} header cols`;
  if (dialect?.hasHeader && headerColumns > 0) return `Header row + ${columnLabel}`;
  if (dialect?.hasHeader) return "Header row";
  if (headerColumns > 0) return columnLabel;
  return "No header";
}

function headerColumnDisplayLabel(count) {
  return tf(count === 1 ? "format.header.column" : "format.header.columns", { count: formatCount(count) });
}

function headerModeDisplayLabel(dialect = metadata?.dialect) {
  if (localePreference === defaultLocale) return headerModeLabel(dialect);
  const headerColumns = headerColumnsValue(dialect);
  const columnLabel = headerColumnDisplayLabel(headerColumns);
  if (dialect?.hasHeader && headerColumns > 0) return tf("format.header.rowPlusColumns", { columns: columnLabel });
  if (dialect?.hasHeader) return t("format.header.row");
  if (headerColumns > 0) return columnLabel;
  return t("format.header.none");
}

function workbookSheetOptions() {
  const sheets = metadata?.workbook?.sheets;
  return Array.isArray(sheets) ? sheets : [];
}

function workbookSheetSignature(sheets = workbookSheetOptions()) {
  return sheets.map((sheet) => `${sheet.index}:${sheet.name}`).join("|");
}

function syncWorkbookSheetControls() {
  if (!workbookSheetSelect) return;
  document.querySelector("#workbookRegionButton").disabled = !documentId || !metadata?.workbook || dirty || Boolean(largeReadControl) || workbookRegionBusy;
  const sheets = workbookSheetOptions();
  const signature = workbookSheetSignature(sheets);
  const renderSignature = `${localePreference}:${signature}`;
  if (workbookSheetSelect.dataset.signature !== renderSignature) {
    const fragment = document.createDocumentFragment();
    if (!sheets.length) {
      const option = document.createElement("option");
      option.value = "";
      option.textContent = t("workbook.sheetFallback");
      fragment.append(option);
    } else {
      for (const sheet of sheets) {
        const option = document.createElement("option");
        option.value = String(sheet.index);
        option.textContent = sheet.name || tf("workbook.sheetNumber", { index: sheet.index });
        fragment.append(option);
      }
    }
    workbookSheetSelect.replaceChildren(fragment);
    workbookSheetSelect.dataset.signature = renderSignature;
  }
  const selectedIndex = metadata?.workbook?.selectedSheetIndex;
  const selectedValue = Number.isInteger(selectedIndex) && selectedIndex > 0 ? String(selectedIndex) : "";
  if (selectedValue && [...workbookSheetSelect.options].some((option) => option.value === selectedValue)) {
    workbookSheetSelect.value = selectedValue;
  }
  workbookViewBar.hidden = !documentId || !sheets.length;
  workbookSheetSelect.hidden = true;
  const blocked = !documentId || dirty || Boolean(largeReadControl) || workbookViewBusy || workbookRegionBusy;
  workbookSheetSelect.disabled = blocked || sheets.length <= 1;
  const members = metadata?.workbook?.mergedSheets || [];
  const merged = members.length > 1;
  const candidates = metadata?.workbook?.matchingSheets || members;
  const tabsSignature = `${renderSignature}:${candidates.map(sheet => sheet.index).join(",")}`;
  if (workbookTabs.dataset.signature !== tabsSignature) {
    const tabs = sheets.map(sheet => {
      const button = document.createElement("button");
      button.type = "button";
      button.setAttribute("role", "tab");
      button.dataset.sheetIndex = String(sheet.index);
      button.textContent = sheet.name || tf("workbook.sheetNumber", { index: sheet.index });
      button.title = button.textContent;
      button.addEventListener("click", () => { workbookSheetSelect.value = String(sheet.index); void switchWorkbookSheet(false); });
      return button;
    });
    if (candidates.length > 1) {
      const button = document.createElement("button");
      button.id = "workbookMergeButton";
      button.type = "button";
      button.setAttribute("role", "tab");
      button.textContent = "merged sheet";
      button.title = candidates.map(sheet => sheet.name).join(" / ");
      button.addEventListener("click", () => void switchWorkbookSheet(true));
      tabs.push(button);
    }
    workbookTabs.replaceChildren(...tabs);
    workbookTabs.dataset.signature = tabsSignature;
  }
  for (const button of workbookTabs.children) {
    const active = button.id === "workbookMergeButton" ? merged : !merged && button.dataset.sheetIndex === selectedValue;
    button.setAttribute("aria-selected", String(active));
    button.tabIndex = active ? 0 : -1;
    button.disabled = blocked;
  }
  const warning = metadata?.workbook?.mergeWarning;
  workbookMergeMembers.textContent = warning ? tf("workbook.mergeWarning", { message: warning }) : merged ? tf("workbook.members", { count: members.length, names: members.map(sheet => sheet.name).join(" / ") }) : "";
  document.body.dataset.workbookView = merged ? "merged" : "single";
  workbookSheetSelect.title = dirty
    ? t("workbook.status.saveOrReload")
    : sheets.length > 1
      ? t("workbook.worksheetTitle")
      : t("workbook.noAlternateWorksheet");
  workbookSheetSelect.setAttribute("aria-label", t("workbook.worksheetAria"));
  document.body.dataset.workbookSheetOptions = signature;
  document.body.dataset.workbookSheetSwitchBlocked = dirty && sheets.length > 1 ? "dirty" : "";
}

function canSwitchWorkbookSheet() {
  return Boolean(documentId && workbookSheetOptions().length > 1 && !dirty);
}

function focusWorkbookSheetSelector() {
  const sheets = workbookSheetOptions();
  if (!documentId || !sheets.length) {
    status.textContent = t("workbook.status.openWorkbook");
    return;
  }
  if (sheets.length <= 1) {
    status.textContent = t("workbook.status.onlyOneWorksheet");
    return;
  }
  if (dirty) {
    status.textContent = t("workbook.status.saveOrReload");
    syncWorkbookSheetControls();
    return;
  }
  syncWorkbookSheetControls();
  workbookTabs.querySelector('[aria-selected="true"]')?.focus();
  status.textContent = tf("workbook.status.chooseWorksheet", { count: formatCount(sheets.length) });
}

async function switchWorkbookSheet(merge = false) {
  const sheets = workbookSheetOptions();
  const selectedIndex = Number.parseInt(workbookSheetSelect?.value || "", 10);
  const sheet = sheets.find((item) => item.index === selectedIndex);
  if (!sheet || !documentId) {
    syncWorkbookSheetControls();
    return;
  }
  if (workbookViewBusy || largeReadControl) return;
  if (sheet.index === metadata?.workbook?.selectedSheetIndex && merge === Boolean(metadata?.workbook?.mergedSheets?.length)) return;
  if (dirty) {
    status.textContent = t("workbook.status.saveOrReload");
    syncWorkbookSheetControls();
    return;
  }
  if (largeRead || merge) {
    const switched = await controlLargeRead("worksheet", { sheetIndex: sheet.index, mergeMatchingSheets: merge });
    if (switched && merge && !metadata?.workbook?.mergedSheets?.length && !metadata?.workbook?.mergeWarning) workbookMergeMembers.textContent = t("workbook.noMatch");
    return;
  }
  const path = metadata?.path || activeFileEntry?.detail || pathInput.value.trim();
  if (!path || path === "temporary upload") {
    status.textContent = t("workbook.status.needsLocalPath");
    syncWorkbookSheetControls();
    return;
  }
  const previousSheet = metadata?.workbook?.selectedSheetName || "";
  const sheetLabel = sheet.name || tf("workbook.sheetNumber", { index: sheet.index });
  status.textContent = tf("workbook.status.opening", { sheet: sheetLabel });
  document.body.dataset.workbookSheetSwitch = `${previousSheet}->${sheetLabel}`;
  workbookViewBusy = true;
  syncWorkbookSheetControls();
  try {
    await openPath(path, {
      applyRules: false,
      formatOverride: { sheetIndex: sheet.index, numberFormatRegion: metadata.workbook.numberFormatRegion || "raw", mergeMatchingSheets: merge },
      showOpeningStatus: false,
    });
    status.textContent = tf("workbook.status.opened", { sheet: sheetLabel });
  } catch (error) {
    status.textContent = tf("workbook.status.failed", { message: error.message });
  } finally {
    workbookViewBusy = false;
    syncWorkbookSheetControls();
    if (merge && !metadata?.workbook?.mergedSheets?.length && !metadata?.workbook?.mergeWarning) workbookMergeMembers.textContent = t("workbook.noMatch");
  }
}

function syncDelimiterControls() {
  if (!delimiterSelect || !delimiterCustomInput || !applyDelimiterButton) return;
  if (!delimiterDraftDirty) {
    delimiterSelect.value = delimiterOptionValue();
    delimiterCustomInput.value = delimiterCustomValue();
  }
  const custom = delimiterSelect.value === "custom";
  delimiterSelect.disabled = !documentId || readOnly;
  delimiterCustomInput.disabled = !documentId || readOnly || !custom;
  applyDelimiterButton.disabled = !documentId || readOnly;
  document.body.dataset.delimiter = delimiterOptionValue();
  document.body.dataset.delimiterDraft = delimiterDraftDirty
    ? `${delimiterSelect.value}:${custom ? delimiterCustomInput.value : ""}`
    : "";
}

function syncEncodingControls() {
  if (!encodingSelect || !applyEncodingButton) return;
  const value = encodingValue();
  if (!encodingDraftDirty) {
    const hasOption = Array.from(encodingSelect.options).some((option) => option.value === value);
    encodingSelect.value = hasOption ? value : "utf-8";
  }
  encodingSelect.disabled = !documentId || readOnly;
  applyEncodingButton.disabled = !documentId || readOnly;
  document.body.dataset.encoding = value;
  document.body.dataset.encodingDraft = encodingDraftDirty ? encodingSelect.value : "";
}

function syncQuotePolicyControls() {
  if (!quoteModeSelect || !quoteCharSelect || !quoteEscapeSelect) return;
  if (quotePolicyDraftDirty) {
    settingsQuoteSummary.textContent = selectedQuotePolicySummary();
  } else {
    quoteModeSelect.value = quoteModeValue();
    quoteCharSelect.value = quoteCharValue();
    quoteEscapeSelect.value = quoteEscapeValue();
    const mapLimit = quoteMapLimitLabel();
    settingsQuoteSummary.textContent = metadata
      ? `${quotePolicySettingsSummary(quoteModeValue(), quoteCharValue(), quoteEscapeValue())}${mapLimit ? ` · ${mapLimit}` : ""}`
      : quotePolicySettingsSummary("minimal", "double", "double");
  }
  const dialect = metadata?.dialect;
  quoteHeaderRuleToggle.checked = Boolean(dialect?.quoteHeader);
  quoteBodyRuleToggle.checked = Boolean(dialect?.quoteBody);
  quoteColumnRuleToggle.checked = Boolean(dialect && isSourceColumnQuoted(sourceColFor(selected.col)));
  const activeSourceCellAvailable = Boolean(documentId && columns.length > 0 && selected.row < sourceRowCount);
  const selectionRuleAvailable = Boolean(documentId && columns.length > 0 && sourceRowCount > 0);
  const coordinateRuleAvailable = Boolean(documentId && columns.length > 0 && sourceRowCount + dataStartRow > 0);
  quoteHeaderRuleToggle.disabled = !documentId || readOnly;
  quoteBodyRuleToggle.disabled = !documentId || readOnly;
  quoteColumnRuleToggle.disabled = !documentId || readOnly || columns.length === 0;
  addQuoteCellRuleButton.disabled = readOnly || !activeSourceCellAvailable;
  addNoQuoteCellRuleButton.disabled = readOnly || !activeSourceCellAvailable;
  clearCellQuoteRuleButton.disabled = readOnly || !activeSourceCellAvailable;
  quoteSelectionRuleButton.disabled = readOnly || !selectionRuleAvailable;
  noQuoteSelectionRuleButton.disabled = readOnly || !selectionRuleAvailable;
  clearSelectionQuoteRuleButton.disabled = readOnly || !selectionRuleAvailable;
  quoteRuleColumnInput.disabled = readOnly || !coordinateRuleAvailable;
  quoteRuleColumnActionSelect.disabled = readOnly || !coordinateRuleAvailable;
  applyQuoteColumnRuleButton.disabled = readOnly || !coordinateRuleAvailable;
  quoteRuleColumnPatternInput.disabled = readOnly || !coordinateRuleAvailable;
  quoteRuleColumnPatternModeSelect.disabled = readOnly || !coordinateRuleAvailable;
  quoteRuleColumnPatternActionSelect.disabled = readOnly || !coordinateRuleAvailable;
  applyQuoteColumnPatternRuleButton.disabled = readOnly || !coordinateRuleAvailable;
  quoteRuleValuePatternInput.disabled = readOnly || !selectionRuleAvailable;
  quoteRuleValuePatternModeSelect.disabled = readOnly || !selectionRuleAvailable;
  quoteRuleValuePatternActionSelect.disabled = readOnly || !selectionRuleAvailable;
  previewQuoteValuePatternRuleButton.disabled = readOnly || !selectionRuleAvailable;
  applyQuoteValuePatternRuleButton.disabled = readOnly || !selectionRuleAvailable;
  quoteRuleRowStartInput.disabled = readOnly || !coordinateRuleAvailable;
  quoteRuleRowEndInput.disabled = readOnly || !coordinateRuleAvailable;
  quoteRuleRowActionSelect.disabled = readOnly || !coordinateRuleAvailable;
  applyQuoteRowRangeRuleButton.disabled = readOnly || !coordinateRuleAvailable;
  if (coordinateRuleAvailable && document.activeElement !== quoteRuleRowStartInput && document.activeElement !== quoteRuleRowEndInput) {
    const defaultRow = String(selectedSourceRow() + 1);
    const previousStart = quoteRuleRowStartInput.dataset.syncedValue || "";
    const previousEnd = quoteRuleRowEndInput.dataset.syncedValue || "";
    const stillUsingDefault =
      quoteRuleRowStartInput.value === "" ||
      quoteRuleRowEndInput.value === "" ||
      (quoteRuleRowStartInput.value === previousStart && quoteRuleRowEndInput.value === previousEnd);
    if (stillUsingDefault) {
      quoteRuleRowStartInput.value = defaultRow;
      quoteRuleRowEndInput.value = defaultRow;
      quoteRuleRowStartInput.dataset.syncedValue = defaultRow;
      quoteRuleRowEndInput.dataset.syncedValue = defaultRow;
    }
  }
  if (coordinateRuleAvailable && document.activeElement !== quoteRuleColumnInput) {
    const defaultColumn = quoteRuleColumnLabel(sourceColFor(selected.col));
    const previousDefaultColumn = quoteRuleColumnInput.dataset.syncedValue || "";
    if (quoteRuleColumnInput.value === "" || quoteRuleColumnInput.value === previousDefaultColumn) {
      quoteRuleColumnInput.value = defaultColumn;
      quoteRuleColumnInput.dataset.syncedValue = defaultColumn;
    }
  }
  quoteRuleRowInput.disabled = readOnly || !coordinateRuleAvailable;
  quoteRuleColInput.disabled = readOnly || !coordinateRuleAvailable;
  quoteRuleActionSelect.disabled = readOnly || !coordinateRuleAvailable;
  applyQuoteCoordinateRuleButton.disabled = readOnly || !coordinateRuleAvailable;
  if (coordinateRuleAvailable && document.activeElement !== quoteRuleRowInput && document.activeElement !== quoteRuleColInput) {
    const defaultRow = String(selectedSourceRow() + 1);
    const defaultCol = String(sourceColFor(selected.col) + 1);
    const previousDefaultRow = quoteRuleRowInput.dataset.syncedValue || "";
    const previousDefaultCol = quoteRuleColInput.dataset.syncedValue || "";
    const stillUsingDefault =
      quoteRuleRowInput.value === "" ||
      quoteRuleColInput.value === "" ||
      (quoteRuleRowInput.value === previousDefaultRow && quoteRuleColInput.value === previousDefaultCol);
    if (stillUsingDefault) {
      quoteRuleRowInput.value = defaultRow;
      quoteRuleColInput.value = defaultCol;
      quoteRuleRowInput.dataset.syncedValue = defaultRow;
      quoteRuleColInput.dataset.syncedValue = defaultCol;
    }
  }
  if (resetQuotePolicyButton) {
    resetQuotePolicyButton.disabled = !documentId || readOnly || !quoteOnlyPolicyModified();
  }
  renderQuoteRuleList();
}

function syncLineEndingControls() {
  if (!lineEndingSelect || !applyLineEndingButton) return;
  const value = lineEndingValue();
  if (!lineEndingDraftDirty) {
    lineEndingSelect.value = value;
  }
  lineEndingSelect.disabled = !documentId || readOnly;
  applyLineEndingButton.disabled = !documentId || readOnly;
  document.body.dataset.lineEnding = value;
  document.body.dataset.lineEndingDraft = lineEndingDraftDirty ? normalizeLineEndingName(lineEndingSelect.value) : "";
}

function quotePolicySettingsModified() {
  if (delimiterDraftDirty || encodingDraftDirty || lineEndingDraftDirty || quotePolicyDraftDirty) return true;
  return quoteOnlyPolicyModified();
}

function quoteOnlyPolicyModified() {
  if (quotePolicyDraftDirty) return true;
  if (!documentId) return false;
  const settings = currentQuoteRuleSettings();
  return (
    settings.quoteMode !== "minimal" ||
    settings.quoteChar !== "double" ||
    normalizeQuoteEscapeValue(settings.quoteEscape) !== "double" ||
    settings.quoteHeader ||
    settings.quoteBody ||
    settings.quoteColumns.length > 0 ||
    settings.quoteCells.length > 0 ||
    settings.noQuoteCells.length > 0
  );
}

function documentFormatSummary() {
  return `${encodingLabel()} · ${delimiterLabel(metadata.dialect)} · ${lineEndingLabel()} · ${quotePolicyLabel(metadata.dialect)} · ${headerModeLabel(metadata.dialect)}`;
}

function documentFormatDisplaySummary() {
  return `${encodingDisplayLabel()} · ${delimiterDisplayLabel(metadata.dialect)} · ${lineEndingLabel()} · ${quotePolicyDisplayLabel(metadata.dialect)} · ${headerModeDisplayLabel(metadata.dialect)}`;
}

function currentFormatPreset() {
  if (!metadata?.dialect) return null;
  const quoteSettings = currentQuoteRuleSettings();
  return {
    id: "",
    name: documentFormatSummary(),
    delimiter: delimiterChar(metadata.dialect),
    delimiterName: metadata.dialect.delimiterName || delimiterLabel(metadata.dialect).toLowerCase(),
    hasHeader: Boolean(metadata.dialect.hasHeader),
    headerColumns: headerColumnsValue(metadata.dialect),
    encodingName: metadata.encoding?.name ?? "utf-8",
    lineEndingName: lineEndingValue(metadata.lineEnding),
    ...quoteSettings,
    rules: [],
  };
}

function formatPresets() {
  try {
    const parsed = JSON.parse(localStorage.getItem(formatPresetsStorageKey) || "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((preset) => preset && typeof preset === "object" && typeof preset.id === "string")
      .map((preset) => ({
        ...preset,
        headerColumns: normalizeHeaderColumns(preset.headerColumns),
        quoteChar: preset.quoteChar || "double",
        quoteMode: preset.quoteMode || "minimal",
        quoteEscape: normalizeQuoteEscapeValue(preset.quoteEscape),
        ...formatPresetQuoteSettings(preset),
        lineEndingName: normalizeLineEndingName(preset.lineEndingName),
        rules: normalizeFormatRules(preset.rules),
      }))
      .slice(0, formatPresetsLimit);
  } catch {
    return [];
  }
}

function saveFormatPresets(presets) {
  localStorage.setItem(formatPresetsStorageKey, JSON.stringify(presets.slice(0, formatPresetsLimit)));
  document.body.dataset.formatPresets = String(presets.length);
  renderFormatPresetSelect();
  renderSettingsPanel();
}

function renderFormatPresetSelect() {
  const selectedValue = formatPresetSelect.value;
  const presets = formatPresets();
  const options = [new Option(t("settings.formats.presetEmpty"), "")];
  for (const preset of presets) {
    const ruleCount = preset.rules?.length ?? 0;
    const label = ruleCount > 0 ? `${preset.name || preset.id} (${ruleCount})` : preset.name || preset.id;
    options.push(new Option(label, preset.id));
  }
  formatPresetSelect.replaceChildren(...options);
  if (presets.some((preset) => preset.id === selectedValue)) {
    formatPresetSelect.value = selectedValue;
  }
  formatPresetSelect.disabled = !documentId || presets.length === 0;
  applyFormatPresetButton.disabled = !documentId || readOnly || !formatPresetSelect.value;
  document.body.dataset.formatPresets = String(presets.length);
}

function saveCurrentFormatPreset(rulePattern = "") {
  const preset = currentFormatPreset();
  if (!preset) {
    status.textContent = t("settings.formats.statusOpenFileBeforeSave");
    return null;
  }
  const id = formatPresetID(preset);
  const existing = formatPresets().find((item) => item.id === id);
  const rules = normalizeFormatRules(existing?.rules);
  let ruleKey = "";
  if (rulePattern) {
    const normalized = normalizeFormatRule({ pattern: rulePattern });
    ruleKey = normalized ? formatRuleKey(normalized) : "";
    if (normalized && !rules.some((rule) => formatRuleKey(rule) === formatRuleKey(normalized))) {
      rules.push(normalized);
    }
  }
  const saved = { ...preset, id, name: formatPresetName(preset), rules };
  const otherPresets = formatPresets()
    .filter((item) => item.id !== id)
    .map((item) => (
      ruleKey
        ? { ...item, rules: normalizeFormatRules(item.rules).filter((rule) => formatRuleKey(rule) !== ruleKey) }
        : item
    ));
  const presets = [saved, ...otherPresets].slice(0, formatPresetsLimit);
  saveFormatPresets(presets);
  formatPresetSelect.value = id;
  document.body.dataset.formatPresetPreview = formatPresetPreview(saved);
  status.textContent = rulePattern
    ? tf("settings.formats.statusSavedRule", { rule: rulePattern, preset: saved.name })
    : tf("settings.formats.statusSavedPreset", { preset: saved.name });
  updateCommandState();
  return saved;
}

function saveCurrentFormatRule() {
  const pattern = formatRuleInput.value.trim() || defaultFormatRulePattern();
  if (!pattern) {
    status.textContent = t("settings.formats.statusRulePatternRequired");
    return;
  }
  const saved = saveCurrentFormatPreset(pattern);
  if (!saved) return;
  formatRuleInput.value = pattern;
  document.body.dataset.formatRulePreview = `${formatRuleTarget(pattern)}:${formatRulePattern(pattern)}`;
}

async function applySelectedFormatPreset() {
  if (!ensureEditable("Apply Format Preset")) return;
  const preset = formatPresets().find((item) => item.id === formatPresetSelect.value);
  if (!preset) {
    status.textContent = t("settings.formats.statusChoosePreset");
    return;
  }
  const path = metadata?.path || pathInput.value.trim();
  if (!path) {
    status.textContent = t("settings.formats.statusOpenLocal");
    return;
  }
  document.body.dataset.formatPresetPreview = formatPresetPreview(preset);
  await openPath(path, { preset });
}

function exportFormatPresets() {
  const presets = formatPresets();
  const ruleCount = presets.reduce((sum, preset) => sum + normalizeFormatRules(preset.rules).length, 0);
  const quoteRuleCount = presets.reduce((sum, preset) => sum + formatPresetQuoteRuleCount(preset), 0);
  const payload = {
    kind: formatPresetExportKind,
    version: 1,
    exportedAt: new Date().toISOString(),
    presets: presets.map((preset) => ({
      id: preset.id,
      name: preset.name,
      delimiter: preset.delimiter,
      delimiterName: preset.delimiterName,
      hasHeader: Boolean(preset.hasHeader),
      headerColumns: normalizeHeaderColumns(preset.headerColumns),
      encodingName: preset.encodingName || "utf-8",
      lineEndingName: normalizeLineEndingName(preset.lineEndingName),
      quoteChar: preset.quoteChar || "double",
      quoteMode: preset.quoteMode || "minimal",
      quoteEscape: normalizeQuoteEscapeValue(preset.quoteEscape),
      quoteHeader: Boolean(preset.quoteHeader),
      quoteBody: Boolean(preset.quoteBody),
      quoteColumns: normalizeIntegerList(preset.quoteColumns),
      quoteCells: normalizeQuoteRuleCells(preset.quoteCells),
      noQuoteCells: normalizeQuoteRuleCells(preset.noQuoteCells),
      rules: normalizeFormatRules(preset.rules),
    })),
  };
  const text = `${JSON.stringify(payload, null, 2)}\n`;
  window.__opencsvLastFormatPresetExportText = text;
  document.body.dataset.formatPresetExport = `${presets.length}:${ruleCount}:${quoteRuleCount}`;
  document.body.dataset.formatPresetExportPreview = text.slice(0, 500);
  triggerDownload(text, "opencsv-format-presets.json", "application/json;charset=utf-8");
  status.textContent = tf("settings.formats.statusExported", { count: formatCount(presets.length) });
}

function showFormatPresetImportPanel() {
  openSettingsPanel();
  formatPresetImportPanel.hidden = false;
  formatPresetImportText.value = "";
  document.body.dataset.formatPresetImportPanel = "open";
  syncFormatPresetImportControls();
  formatPresetImportText.focus();
}

function cancelFormatPresetImport() {
  formatPresetImportPanel.hidden = true;
  formatPresetImportText.value = "";
  document.body.dataset.formatPresetImportPanel = "closed";
  syncFormatPresetImportControls();
}

function syncFormatPresetImportControls() {
  if (!formatPresetImportText) return;
  applyFormatPresetImportButton.disabled = formatPresetImportText.value.trim() === "";
}

function applyFormatPresetImport() {
  try {
    const imported = parseFormatPresetImport(formatPresetImportText.value);
    const next = mergeImportedFormatPresets(formatPresets(), imported);
    saveFormatPresets(next);
    formatPresetImportPanel.hidden = true;
    formatPresetImportText.value = "";
    const importedRules = imported.reduce((sum, preset) => sum + normalizeFormatRules(preset.rules).length, 0);
    document.body.dataset.formatPresetImport = `${imported.length}:${importedRules}`;
    document.body.dataset.formatPresetImportPanel = "closed";
    status.textContent = tf("settings.formats.statusImported", { count: formatCount(imported.length) });
    updateCommandState();
  } catch (error) {
    status.textContent = tf("settings.formats.statusImportFailed", { message: localizedFormatPresetImportError(error.message) });
    document.body.dataset.formatPresetImport = "error";
  }
  syncFormatPresetImportControls();
}

function localizedFormatPresetImportError(message) {
  const key = {
    "invalid JSON": "settings.formats.errorInvalidJson",
    "missing presets array": "settings.formats.errorMissingPresets",
    "no valid presets": "settings.formats.errorNoValidPresets",
  }[message];
  return key ? t(key) : message;
}

function parseFormatPresetImport(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("invalid JSON");
  }
  const rawPresets = Array.isArray(parsed) ? parsed : parsed?.presets;
  if (!Array.isArray(rawPresets)) {
    throw new Error("missing presets array");
  }
  const imported = [];
  for (const raw of rawPresets) {
    const preset = normalizeImportedFormatPreset(raw);
    if (preset && !imported.some((item) => item.id === preset.id)) imported.push(preset);
  }
  if (!imported.length) throw new Error("no valid presets");
  return imported.slice(0, formatPresetsLimit);
}

function normalizeImportedFormatPreset(raw) {
  if (!raw || typeof raw !== "object") return null;
  const delimiter = normalizeImportedDelimiter(raw.delimiter, raw.delimiterName);
  const quoteChar = ["double", "single", "none"].includes(raw.quoteChar) ? raw.quoteChar : "double";
  const quoteMode = ["minimal", "always", "never", "manual"].includes(raw.quoteMode) ? raw.quoteMode : "minimal";
  const quoteEscape = normalizeQuoteEscapeValue(raw.quoteEscape);
  const preset = {
    id: "",
    name: "",
    delimiter,
    delimiterName: normalizeImportedDelimiterName(raw.delimiterName, delimiter),
    hasHeader: Boolean(raw.hasHeader),
    headerColumns: normalizeHeaderColumns(raw.headerColumns),
    encodingName: typeof raw.encodingName === "string" && raw.encodingName.trim() ? raw.encodingName.trim() : "utf-8",
    lineEndingName: normalizeLineEndingName(raw.lineEndingName),
    quoteChar,
    quoteMode,
    quoteEscape,
    quoteHeader: normalizeQuoteRuleBoolean(raw.quoteHeader),
    quoteBody: normalizeQuoteRuleBoolean(raw.quoteBody),
    quoteColumns: normalizeIntegerList(raw.quoteColumns),
    quoteCells: normalizeQuoteRuleCells(raw.quoteCells),
    noQuoteCells: normalizeQuoteRuleCells(raw.noQuoteCells),
    rules: normalizeFormatRules(raw.rules),
  };
  preset.id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim().slice(0, 160) : formatPresetID(preset);
  preset.name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim().slice(0, 120) : formatPresetName(preset);
  return preset;
}

function normalizeImportedDelimiter(value, name) {
  if (value === "\t" || value === "\\t") return "\t";
  if (typeof value === "string" && value.length > 0) return value[0];
  const lower = typeof name === "string" ? name.trim().toLowerCase() : "";
  if (lower === "tab" || lower === "tsv") return "\t";
  if (lower === "semicolon") return ";";
  if (lower === "pipe") return "|";
  if (lower === "space") return " ";
  return ",";
}

function normalizeImportedDelimiterName(value, delimiter) {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (delimiter === "\t") return "tab";
  if (delimiter === ";") return "semicolon";
  if (delimiter === "|") return "pipe";
  if (delimiter === " ") return "space";
  if (delimiter === ",") return "comma";
  return delimiter;
}

function mergeImportedFormatPresets(existing, imported) {
  const importedIDs = new Set(imported.map((preset) => preset.id));
  return [
    ...imported,
    ...existing.filter((preset) => !importedIDs.has(preset.id)),
  ].slice(0, formatPresetsLimit);
}

function openSettingsPanel() {
  setViewMode("settings");
}

function renderSettingsPanel() {
  if (!settingsPresetList) return;
  mergeMatchingSheetsCheckbox.checked = mergeMatchingSheets;
  syncLocaleControls();
  syncThemeControls();
  syncAutoRefreshControls();
  syncUpdateCheckControls();
  syncFilterHistoryControls();
  syncCustomLinkProtocolControls();
  syncDelimiterControls();
  syncEncodingControls();
  syncQuotePolicyControls();
  syncEditorAppearanceControls();
  const presets = formatPresets();
  const filters = savedFilters();
  const recent = recentFilters();
  const sorts = savedSorts();
  const query = settingsSearch.value.trim().toLowerCase();
  const visiblePresets = query
    ? presets.filter((preset) => formatPresetSearchText(preset).includes(query))
    : presets;
  const sectionState = settingsSectionModifiedState({ presets, filters, recent, sorts });
  settingsModifiedBadge.textContent = sectionState.modified.length ? t("settings.modified") : t("settings.defaults");
  settingsFormatSummary.textContent = tf("settings.formats.summary", {
    presets: formatCount(presets.length),
    rules: formatCount(presets.reduce((sum, preset) => sum + normalizeFormatRules(preset.rules).length, 0)),
    quoteRules: formatCount(presets.reduce((sum, preset) => sum + formatPresetQuoteRuleCount(preset), 0)),
  });
  settingsViewsSummary.textContent = tf("settings.savedViews.summary", {
    filters: formatCount(filters.length),
    recent: formatCount(recent.length),
    sorts: formatCount(sorts.length),
    history: filterHistoryLimitLabel(),
  });
  resetFormatPresetsButton.disabled = presets.length === 0;
  if (resetSavedViewsButton) {
    resetSavedViewsButton.disabled = !sectionState.state["Saved filters and sorts"];
  }
  syncSettingsSectionBadges(sectionState);
  renderSavedViewSettingsList(filters, sorts, query);
  settingsPresetList.replaceChildren();
  document.body.dataset.settingsPresetCount = String(presets.length);
  document.body.dataset.settingsVisiblePresetCount = String(visiblePresets.length);
  if (visiblePresets.length === 0) {
    settingsPresetList.append(emptySettingsNode(presets.length ? t("settings.formats.noMatches") : t("settings.formats.empty")));
  } else {
    for (const preset of visiblePresets) {
      settingsPresetList.append(formatPresetSettingsRow(preset));
    }
  }
  filterSettingsSections(query);
}

function settingsSectionModifiedState({ presets = formatPresets(), filters = savedFilters(), recent = recentFilters(), sorts = savedSorts() } = {}) {
  const state = {
    Language: localePreferenceModified(),
    "Saved filters and sorts": savedViewsSettingsModified({ filters, recent, sorts }),
    Theme: themePreferenceModified(),
    Workbooks: !mergeMatchingSheets,
    "External changes": autoRefreshModeModified(),
    Updates: updateCheckModeModified() || Boolean(updateCheckState?.checkedAt),
    "Link protocols": customLinkProtocolsModified(),
    "Quote policy": quotePolicySettingsModified(),
    "Editor appearance": editorAppearanceModified(),
    "File format presets": presets.length > 0,
  };
  const modified = Object.entries(state)
    .filter(([, value]) => value)
    .map(([label]) => label);
  return { state, modified };
}

function syncSettingsSectionBadges(sectionState = settingsSectionModifiedState()) {
  if (!settingsPanel) return;
  const modifiedLabels = [];
  for (const section of settingsPanel.querySelectorAll(".settings-section")) {
    const label = section.getAttribute("aria-label") || "";
    const modified = Boolean(sectionState.state[label]);
    section.dataset.modified = String(modified);
    let badge = section.querySelector(":scope > header .settings-section-state");
    if (!badge) {
      badge = document.createElement("span");
      badge.className = "settings-section-state";
      const actions = section.querySelector(":scope > header .settings-section-actions");
      section.querySelector(":scope > header")?.insertBefore(badge, actions || null);
    }
    badge.textContent = modified ? t("settings.modified") : t("settings.defaults");
    badge.dataset.state = modified ? "modified" : "default";
    badge.title = `${label}: ${badge.textContent}`;
    if (modified) modifiedLabels.push(label);
  }
  document.body.dataset.settingsModifiedSections = modifiedLabels.join("|");
  document.body.dataset.settingsModifiedSectionCount = String(modifiedLabels.length);
}

function renderSavedViewSettingsList(filters, sorts, query) {
  if (!settingsSavedViewList) return;
  const items = [
    ...filters.map((item) => ({ kind: "filter", item })),
    ...sorts.map((item) => ({ kind: "sort", item })),
  ];
  const visible = query
    ? items.filter(({ kind, item }) => savedViewSearchText(kind, item).includes(query))
    : items;
  settingsSavedViewList.replaceChildren();
  document.body.dataset.settingsSavedFilterCount = String(filters.length);
  document.body.dataset.settingsSavedSortCount = String(sorts.length);
  document.body.dataset.settingsVisibleSavedViewCount = String(visible.length);
  if (visible.length === 0) {
    settingsSavedViewList.append(emptySettingsNode(items.length ? t("settings.savedViews.noMatches") : t("settings.savedViews.empty")));
    return;
  }
  for (const entry of visible) {
    settingsSavedViewList.append(savedViewSettingsRow(entry.kind, entry.item));
  }
}

function filterSettingsSections(query) {
  if (!settingsPanel) return;
  const sections = Array.from(settingsPanel.querySelectorAll(".settings-section"));
  const visibleLabels = [];
  for (const section of sections) {
    const label = section.getAttribute("aria-label") || "";
    const text = `${label} ${section.textContent}`.toLowerCase();
    const visible = !query || text.includes(query);
    section.hidden = !visible;
    if (visible) visibleLabels.push(label);
  }
  document.body.dataset.settingsVisibleSectionCount = String(visibleLabels.length);
  document.body.dataset.settingsVisibleSections = visibleLabels.join("|");
  if (settingsEmpty) {
    settingsEmpty.hidden = visibleLabels.length > 0;
    settingsEmpty.textContent = query
      ? tf("settings.noMatchesFor", { query: settingsSearch.value.trim() })
      : t("settings.noMatches");
  }
}

function savedViewSearchText(kind, item) {
  return [
    kind,
    item.name,
    item.display,
    item.expression,
    item.filter?.expression,
    ...(item.keys ?? []).flatMap((key) => [key.name, key.mode, key.descending ? "descending" : "ascending"]),
  ].filter(Boolean).join(" ").toLowerCase();
}

function savedViewSettingsRow(kind, item) {
  const row = document.createElement("section");
  row.className = "settings-preset-row";
  row.dataset.savedViewKind = kind;
  row.dataset.savedViewId = item.id;

  const header = document.createElement("header");
  const title = document.createElement("strong");
  title.textContent = item.name;
  const meta = document.createElement("span");
  meta.textContent = kind === "filter"
    ? `${t("settings.savedViews.filter")} · ${item.expression}`
    : item.filter ? localizedSavedSortDisplay(item)
      : `${t("settings.savedViews.sort")} · ${formatStoredSortKeysLocalized(item.keys)}`;
  const actions = document.createElement("div");
  actions.className = "settings-preset-actions";
  const applyButton = settingsActionButton(t("settings.savedViews.apply"));
  applyButton.disabled = !documentId;
  applyButton.addEventListener("click", () => {
    if (kind === "filter") {
      applySavedFilter(item.id);
    } else {
      applySavedSort(item.id);
    }
  });
  const deleteButton = settingsActionButton(t("settings.savedViews.delete"));
  deleteButton.addEventListener("click", () => {
    if (kind === "filter") {
      deleteSavedFilter(item.id);
    } else {
      deleteSavedSort(item.id);
    }
    renderSettingsPanel();
  });
  actions.append(applyButton, deleteButton);
  header.append(title, meta, actions);
  row.append(header);
  return row;
}

function formatPresetSearchText(preset) {
  return [
    preset.name,
    preset.id,
    preset.delimiterName,
    preset.encodingName,
    preset.lineEndingName,
    preset.quoteMode,
    preset.quoteChar,
    preset.quoteEscape,
    quoteRulesSummary(formatPresetQuoteSettings(preset)),
    ...(preset.rules ?? []).map((rule) => rule.pattern),
  ].filter(Boolean).join(" ").toLowerCase();
}

function emptySettingsNode(message) {
  const node = document.createElement("div");
  node.className = "settings-empty";
  node.textContent = message;
  return node;
}

function formatPresetSettingsRow(preset) {
  const row = document.createElement("section");
  row.className = "settings-preset-row";
  row.dataset.presetId = preset.id;

  const header = document.createElement("header");
  const title = document.createElement("strong");
  title.textContent = preset.name || preset.id;
  const presetRules = normalizeFormatRules(preset.rules);
  const quoteRuleCount = formatPresetQuoteRuleCount(preset);
  const meta = document.createElement("span");
  meta.textContent = tf("settings.formats.rowMeta", {
    preview: formatPresetPreview(preset),
    rules: formatCount(presetRules.length),
    quoteRules: formatCount(quoteRuleCount),
  });
  const actions = document.createElement("div");
  actions.className = "settings-preset-actions";
  const presets = formatPresets();
  const presetIndex = presets.findIndex((item) => item.id === preset.id);
  const presetLabel = preset.name || preset.id;
  const moveUpButton = settingsActionButton(t("settings.formats.up"));
  moveUpButton.disabled = presetIndex <= 0;
  moveUpButton.setAttribute("aria-label", tf("settings.formats.movePresetUpAria", { preset: presetLabel }));
  moveUpButton.addEventListener("click", () => moveFormatPreset(preset.id, -1));
  const moveDownButton = settingsActionButton(t("settings.formats.down"));
  moveDownButton.disabled = presetIndex < 0 || presetIndex >= presets.length - 1;
  moveDownButton.setAttribute("aria-label", tf("settings.formats.movePresetDownAria", { preset: presetLabel }));
  moveDownButton.addEventListener("click", () => moveFormatPreset(preset.id, 1));
  const applyButton = settingsActionButton(t("settings.formats.apply"));
  applyButton.disabled = !documentId;
  applyButton.addEventListener("click", async () => {
    formatPresetSelect.value = preset.id;
    await applyFormatPresetToCurrentPath(preset);
  });
  const deleteButton = settingsActionButton(t("settings.formats.delete"));
  deleteButton.addEventListener("click", () => deleteFormatPreset(preset.id));
  actions.append(moveUpButton, moveDownButton, applyButton, deleteButton);
  header.append(title, meta, actions);

  const editForm = formatPresetEditForm(preset);

  const rules = document.createElement("div");
  rules.className = "settings-rule-list";
  if (presetRules.length === 0) {
    const empty = document.createElement("span");
    empty.className = "settings-rule-empty";
    empty.textContent = t("settings.formats.noAutomaticRules");
    rules.append(empty);
  } else {
    for (const [ruleIndex, rule] of presetRules.entries()) {
      const item = document.createElement("div");
      item.className = "settings-rule-row";
      item.dataset.rulePattern = rule.pattern;
      item.dataset.ruleIndex = String(ruleIndex);
      const label = document.createElement("code");
      label.textContent = rule.pattern;
      const moveRuleUp = settingsActionButton(t("settings.formats.up"));
      moveRuleUp.disabled = ruleIndex === 0;
      moveRuleUp.setAttribute("aria-label", tf("settings.formats.moveRuleUpAria", { rule: rule.pattern }));
      moveRuleUp.addEventListener("click", () => moveFormatRule(preset.id, rule.pattern, -1));
      const moveRuleDown = settingsActionButton(t("settings.formats.down"));
      moveRuleDown.disabled = ruleIndex >= presetRules.length - 1;
      moveRuleDown.setAttribute("aria-label", tf("settings.formats.moveRuleDownAria", { rule: rule.pattern }));
      moveRuleDown.addEventListener("click", () => moveFormatRule(preset.id, rule.pattern, 1));
      const remove = settingsActionButton(t("settings.formats.remove"));
      remove.addEventListener("click", () => deleteFormatRule(preset.id, rule.pattern));
      item.append(label, moveRuleUp, moveRuleDown, remove);
      rules.append(item);
    }
  }

  const addRule = document.createElement("form");
  addRule.className = "settings-add-rule";
  const input = document.createElement("input");
  input.type = "text";
  input.placeholder = t("settings.formats.addRulePlaceholder");
  input.setAttribute("aria-label", tf("settings.formats.addRuleAria", { preset: presetLabel }));
  const add = settingsActionButton(t("settings.formats.addRule"));
  add.type = "submit";
  addRule.append(input, add);
  addRule.addEventListener("submit", (event) => {
    event.preventDefault();
    addFormatRuleToPreset(preset.id, input.value);
  });

  row.append(header, editForm, rules, addRule);
  return row;
}

function formatPresetEditForm(preset) {
  const form = document.createElement("form");
  form.className = "settings-preset-edit";
  form.dataset.presetId = preset.id;

  const presetLabel = preset.name || preset.id;
  const nameInput = document.createElement("input");
  nameInput.name = "presetName";
  nameInput.type = "text";
  nameInput.maxLength = 120;
  nameInput.value = preset.name || formatPresetName(preset);
  nameInput.setAttribute("aria-label", tf("settings.formats.presetNameAria", { preset: presetLabel }));

  const delimiterSelect = settingsSelectControl("delimiter", [
    ["comma", t("settings.formats.delimiter.comma")],
    ["tab", t("settings.formats.delimiter.tab")],
    ["semicolon", t("settings.formats.delimiter.semicolon")],
    ["pipe", t("settings.formats.delimiter.pipe")],
    ["space", t("settings.formats.delimiter.space")],
    ["custom", t("settings.formats.delimiter.custom")],
  ], delimiterOptionValue(preset));
  delimiterSelect.setAttribute("aria-label", formatPresetFieldAria("settings.formats.field.delimiter", presetLabel));

  const customDelimiter = document.createElement("input");
  customDelimiter.name = "customDelimiter";
  customDelimiter.type = "text";
  customDelimiter.maxLength = 1;
  customDelimiter.value = delimiterCustomValue(preset);
  customDelimiter.disabled = delimiterSelect.value !== "custom";
  customDelimiter.setAttribute("aria-label", formatPresetFieldAria("settings.formats.field.custom", presetLabel));
  delimiterSelect.addEventListener("change", () => {
    const custom = delimiterSelect.value === "custom";
    customDelimiter.disabled = !custom;
    if (!custom) customDelimiter.value = "";
  });

  const headerRow = document.createElement("input");
  headerRow.name = "hasHeader";
  headerRow.type = "checkbox";
  headerRow.checked = Boolean(preset.hasHeader);
  headerRow.setAttribute("aria-label", formatPresetFieldAria("settings.formats.field.headerRow", presetLabel));

  const headerColumns = document.createElement("input");
  headerColumns.name = "headerColumns";
  headerColumns.type = "number";
  headerColumns.min = "0";
  headerColumns.max = "64";
  headerColumns.step = "1";
  headerColumns.value = String(normalizeHeaderColumns(preset.headerColumns));
  headerColumns.setAttribute("aria-label", formatPresetFieldAria("settings.formats.field.headerCols", presetLabel));

  const encodingSelectEdit = settingsSelectControl("encodingName", [
    ["utf-8", "UTF-8"],
    ["utf-8-bom", "UTF-8 BOM"],
    ["utf-16le", "UTF-16 LE"],
    ["utf-16le-bom", "UTF-16 LE BOM"],
    ["utf-16be", "UTF-16 BE"],
    ["utf-16be-bom", "UTF-16 BE BOM"],
    ["shift-jis", "Shift-JIS"],
    ["gbk", "GBK"],
    ["windows-1252", "Windows-1252"],
    ["legacy-single-byte", t("settings.formats.encoding.legacy")],
  ], preset.encodingName || "utf-8");
  encodingSelectEdit.setAttribute("aria-label", formatPresetFieldAria("settings.formats.field.encoding", presetLabel));

  const lineEndingSelectEdit = settingsSelectControl("lineEndingName", [
    ["lf", "LF"],
    ["crlf", "CRLF"],
    ["cr", "CR"],
  ], normalizeLineEndingName(preset.lineEndingName));
  lineEndingSelectEdit.setAttribute("aria-label", formatPresetFieldAria("settings.formats.field.eol", presetLabel));

  const quoteModeSelectEdit = settingsSelectControl("quoteMode", [
    ["minimal", t("settings.formats.quoteMode.minimal")],
    ["always", t("settings.formats.quoteMode.always")],
    ["never", t("settings.formats.quoteMode.never")],
    ["manual", t("settings.formats.quoteMode.manual")],
  ], quoteModeValue(preset));
  quoteModeSelectEdit.setAttribute("aria-label", formatPresetFieldAria("settings.formats.field.quoteMode", presetLabel));

  const quoteCharSelectEdit = settingsSelectControl("quoteChar", [
    ["double", t("settings.formats.quoteChar.double")],
    ["single", t("settings.formats.quoteChar.single")],
    ["none", t("settings.formats.quoteChar.none")],
  ], quoteCharValue(preset));
  quoteCharSelectEdit.setAttribute("aria-label", formatPresetFieldAria("settings.formats.field.quoteChar", presetLabel));

  const quoteEscapeSelectEdit = settingsSelectControl("quoteEscape", [
    ["double", t("settings.formats.quoteEscape.double")],
    ["backslash", t("settings.formats.quoteEscape.backslash")],
  ], quoteEscapeValue(preset));
  quoteEscapeSelectEdit.setAttribute("aria-label", formatPresetFieldAria("settings.formats.field.quoteEscape", presetLabel));

  const save = settingsActionButton(t("settings.formats.saveEdit"));
  save.type = "submit";
  save.setAttribute("aria-label", tf("settings.formats.saveEditAria", { preset: presetLabel }));

  form.append(
    settingsControlLabel(t("settings.formats.field.name"), nameInput),
    settingsControlLabel(t("settings.formats.field.delimiter"), delimiterSelect),
    settingsControlLabel(t("settings.formats.field.custom"), customDelimiter),
    settingsCheckboxLabel(t("settings.formats.field.headerRow"), headerRow),
    settingsControlLabel(t("settings.formats.field.headerCols"), headerColumns),
    settingsControlLabel(t("settings.formats.field.encoding"), encodingSelectEdit),
    settingsControlLabel(t("settings.formats.field.eol"), lineEndingSelectEdit),
    settingsControlLabel(t("settings.formats.field.quoteMode"), quoteModeSelectEdit),
    settingsControlLabel(t("settings.formats.field.quoteChar"), quoteCharSelectEdit),
    settingsControlLabel(t("settings.formats.field.quoteEscape"), quoteEscapeSelectEdit),
    save,
  );
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    saveEditedFormatPreset(preset.id, form);
  });
  return form;
}

function formatPresetFieldAria(fieldKey, presetLabel) {
  return tf("settings.formats.fieldAria", { field: t(fieldKey), preset: presetLabel });
}

function settingsControlLabel(labelText, control) {
  const label = document.createElement("label");
  const span = document.createElement("span");
  span.textContent = labelText;
  label.append(span, control);
  return label;
}

function settingsCheckboxLabel(labelText, control) {
  const label = document.createElement("label");
  label.className = "settings-preset-checkbox";
  const span = document.createElement("span");
  span.textContent = labelText;
  label.append(control, span);
  return label;
}

function settingsSelectControl(name, options, selectedValue) {
  const select = document.createElement("select");
  select.name = name;
  for (const [value, label] of options) {
    select.append(new Option(label, value));
  }
  if (options.some(([value]) => value === selectedValue)) {
    select.value = selectedValue;
  } else if (options.length) {
    select.value = options[0][0];
  }
  return select;
}

function settingsActionButton(label) {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = label;
  return button;
}

async function applyFormatPresetToCurrentPath(preset) {
  const path = metadata?.path || pathInput.value.trim();
  if (!path) {
    status.textContent = t("settings.formats.statusOpenLocal");
    return;
  }
  document.body.dataset.formatPresetPreview = formatPresetPreview(preset);
  await openPath(path, { preset });
}

function deleteFormatPreset(presetID) {
  const presets = formatPresets().filter((preset) => preset.id !== presetID);
  saveFormatPresets(presets);
  if (formatPresetSelect.value === presetID) formatPresetSelect.value = "";
  document.body.dataset.formatPresetOrder = presets.map((preset) => preset.id).join("|");
  status.textContent = t("settings.formats.statusDeleted");
  updateCommandState();
}

function moveFormatPreset(presetID, delta) {
  const presets = formatPresets();
  const index = presets.findIndex((preset) => preset.id === presetID);
  const nextIndex = index + delta;
  if (index < 0 || nextIndex < 0 || nextIndex >= presets.length) {
    status.textContent = t("settings.formats.statusPresetOrderUnchanged");
    return;
  }
  const [preset] = presets.splice(index, 1);
  presets.splice(nextIndex, 0, preset);
  saveFormatPresets(presets);
  formatPresetSelect.value = presetID;
  document.body.dataset.formatPresetOrder = presets.map((item) => item.id).join("|");
  status.textContent = tf("settings.formats.statusPresetMoved", {
    direction: t(`settings.formats.direction.${nextIndex < index ? "up" : "down"}`),
  });
  updateCommandState();
}

function saveEditedFormatPreset(presetID, form) {
  let updated = null;
  let found = false;
  const presets = formatPresets().map((preset) => {
    if (preset.id !== presetID) return preset;
    found = true;
    const draft = editedFormatPresetFromForm(preset, form);
    if (!draft) return preset;
    updated = draft;
    return draft;
  });
  if (!found) {
    status.textContent = t("settings.formats.statusPresetNotFound");
    return;
  }
  if (!updated) return;
  saveFormatPresets(presets);
  formatPresetSelect.value = presetID;
  const signature = formatPresetPreview(updated);
  document.body.dataset.formatPresetEdit = `${presetID}:${signature}`;
  document.body.dataset.formatPresetPreview = signature;
  status.textContent = tf("settings.formats.statusUpdatedPreset", { preset: updated.name || formatPresetName(updated) });
  updateCommandState();
}

function editedFormatPresetFromForm(preset, form) {
  const delimiterOption = form.elements.delimiter?.value || "comma";
  let delimiterInfo;
  if (delimiterOption === "custom") {
    const custom = Array.from(form.elements.customDelimiter?.value || "")[0];
    if (!custom) {
      status.textContent = t("settings.formats.statusCustomDelimiterRequired");
      return null;
    }
    delimiterInfo = { delimiter: custom, delimiterName: custom };
  } else {
    delimiterInfo = normalizeDelimiterOverride(delimiterOption);
  }
  const quoteChar = ["double", "single", "none"].includes(form.elements.quoteChar?.value)
    ? form.elements.quoteChar.value
    : "double";
  const quoteMode = ["minimal", "always", "never", "manual"].includes(form.elements.quoteMode?.value)
    ? form.elements.quoteMode.value
    : "minimal";
  const quoteEscape = normalizeQuoteEscapeValue(form.elements.quoteEscape?.value);
  const draft = {
    ...preset,
    delimiter: delimiterInfo.delimiter,
    delimiterName: delimiterInfo.delimiterName,
    hasHeader: Boolean(form.elements.hasHeader?.checked),
    headerColumns: normalizeHeaderColumns(form.elements.headerColumns?.value),
    encodingName: form.elements.encodingName?.value || "utf-8",
    lineEndingName: normalizeLineEndingName(form.elements.lineEndingName?.value),
    quoteChar,
    quoteMode,
    quoteEscape,
    rules: normalizeFormatRules(preset.rules),
  };
  const name = String(form.elements.presetName?.value || "").trim().slice(0, 120);
  draft.name = name || formatPresetName(draft);
  return draft;
}

function deleteFormatRule(presetID, pattern) {
  const key = pattern.toLowerCase();
  const presets = formatPresets().map((preset) => (
    preset.id === presetID
      ? { ...preset, rules: normalizeFormatRules(preset.rules).filter((rule) => rule.pattern.toLowerCase() !== key) }
      : preset
  ));
  saveFormatPresets(presets);
  document.body.dataset.formatRulePreview = `removed:${pattern}`;
  document.body.dataset.formatRuleOrder = formatRuleOrderSignature(presets, presetID);
  status.textContent = tf("settings.formats.statusRuleRemoved", { rule: pattern });
}

function moveFormatRule(presetID, pattern, delta) {
  const key = pattern.toLowerCase();
  let moved = false;
  const presets = formatPresets().map((preset) => {
    const rules = normalizeFormatRules(preset.rules);
    if (preset.id !== presetID) return { ...preset, rules };
    const index = rules.findIndex((rule) => formatRuleKey(rule) === key);
    const nextIndex = index + delta;
    if (index < 0 || nextIndex < 0 || nextIndex >= rules.length) return { ...preset, rules };
    const [rule] = rules.splice(index, 1);
    rules.splice(nextIndex, 0, rule);
    moved = true;
    return { ...preset, rules };
  });
  if (!moved) {
    status.textContent = t("settings.formats.statusRuleOrderUnchanged");
    return;
  }
  saveFormatPresets(presets);
  document.body.dataset.formatRuleOrder = formatRuleOrderSignature(presets, presetID);
  status.textContent = tf("settings.formats.statusRuleMoved", {
    direction: t(`settings.formats.direction.${delta < 0 ? "up" : "down"}`),
  });
  updateCommandState();
}

function formatRuleOrderSignature(presets, presetID) {
  const preset = presets.find((item) => item.id === presetID);
  return normalizeFormatRules(preset?.rules).map((rule) => rule.pattern).join("|");
}

function addFormatRuleToPreset(presetID, pattern) {
  const normalized = normalizeFormatRule({ pattern });
  if (!normalized) {
    status.textContent = t("settings.formats.statusRuleRequired");
    return;
  }
  const key = formatRuleKey(normalized);
  const presets = formatPresets().map((preset) => {
    const rules = normalizeFormatRules(preset.rules).filter((rule) => formatRuleKey(rule) !== key);
    if (preset.id !== presetID) return { ...preset, rules };
    return { ...preset, rules: [...rules, normalized].slice(0, 12) };
  });
  saveFormatPresets(presets);
  document.body.dataset.formatRulePreview = `${formatRuleTarget(normalized.pattern)}:${formatRulePattern(normalized.pattern)}`;
  document.body.dataset.formatRuleOrder = formatRuleOrderSignature(presets, presetID);
  status.textContent = tf("settings.formats.statusRuleAdded", { rule: normalized.pattern });
}

function resetFormatPresets() {
  localStorage.removeItem(formatPresetsStorageKey);
  formatPresetSelect.value = "";
  document.body.dataset.formatPresets = "0";
  document.body.dataset.formatRulePreview = "reset";
  document.body.dataset.formatPresetPreview = "";
  document.body.dataset.formatPresetEdit = "";
  document.body.dataset.formatPresetExport = "";
  document.body.dataset.formatPresetImport = "";
  document.body.dataset.formatPresetImportPanel = "closed";
  formatPresetImportPanel.hidden = true;
  formatPresetImportText.value = "";
  syncFormatPresetImportControls();
  renderFormatPresetSelect();
  renderSettingsPanel();
  updateCommandState();
  status.textContent = t("settings.formats.statusReset");
}

async function applyDelimiter() {
  if (!documentId) {
    status.textContent = t("settings.policy.statusDelimiterOpenFile");
    return;
  }
  if (readOnly) {
    status.textContent = t("settings.policy.statusDelimiterBlockedReadonly");
    return;
  }
  const { delimiter, delimiterName } = delimiterControlValue();
  const response = await fetch("/api/delimiter", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ documentId, delimiter, delimiterName }),
  });
  const payload = await response.json();
  if (!response.ok) {
    status.textContent = tf("settings.policy.statusDelimiterFailed", { message: payload.error ?? "unknown error" });
    return;
  }
  delimiterDraftDirty = false;
  const label = delimiterSettingsLabel({ delimiter, delimiterName });
  applyMutationPayload(payload, tf("settings.policy.statusDelimiterSet", { delimiter: label }));
  syncDelimiterControls();
  updateFormatStatus();
  updateInspector();
  status.textContent = tf("settings.policy.statusDelimiterSet", { delimiter: label });
  document.body.dataset.delimiterPolicy = delimiterName;
}

async function applyEncoding() {
  if (!documentId) {
    status.textContent = t("settings.policy.statusEncodingOpenFile");
    return;
  }
  if (readOnly) {
    status.textContent = t("settings.policy.statusEncodingBlockedReadonly");
    return;
  }
  const encodingName = encodingValue({ name: encodingSelect.value });
  const response = await fetch("/api/encoding", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ documentId, encodingName }),
  });
  const payload = await response.json();
  if (!response.ok) {
    status.textContent = tf("settings.policy.statusEncodingFailed", { message: payload.error ?? "unknown error" });
    return;
  }
  encodingDraftDirty = false;
  const label = encodingSettingsLabel({ name: encodingName });
  applyMutationPayload(payload, tf("settings.policy.statusEncodingSet", { encoding: label }));
  syncEncodingControls();
  updateFormatStatus();
  updateInspector();
  status.textContent = tf("settings.policy.statusEncodingSet", { encoding: encodingSettingsLabel(metadata?.encoding) });
  document.body.dataset.encodingPolicy = encodingValue(metadata?.encoding);
}

async function applyQuotePolicy() {
  if (!documentId) {
    status.textContent = t("settings.quotes.statusOpenFile");
    return;
  }
  if (readOnly) {
    status.textContent = t("settings.quotes.statusBlockedReadonly");
    return;
  }
  const quoteMode = quoteModeSelect.value;
  const quoteChar = quoteCharSelect.value;
  const quoteEscape = quoteEscapeSelect.value;
  const response = await fetch("/api/quote-policy", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ documentId, quoteChar, quoteMode, quoteEscape }),
  });
  const payload = await response.json();
  if (!response.ok) {
    status.textContent = tf("settings.quotes.statusFailed", { message: payload.error ?? "unknown error" });
    return;
  }
  quotePolicyDraftDirty = false;
  const summary = quotePolicySettingsSummary(quoteMode, quoteChar, quoteEscape);
  applyMutationPayload(payload, tf("settings.quotes.statusSet", { summary }));
  if (metadata?.dialect) {
    metadata.dialect.quoteMode = quoteMode;
    metadata.dialect.quoteChar = quoteChar === "single" ? "'" : quoteChar === "none" ? "" : '"';
    metadata.dialect.quoteEscape = quoteEscape;
  }
  syncQuotePolicyControls();
  updateFormatStatus();
  updateInspector();
  status.textContent = tf("settings.quotes.statusSet", { summary });
  document.body.dataset.quotePolicy = `${quoteMode}:${quoteChar}:${quoteEscape}`;
}

async function resetQuotePolicySettings() {
  if (!documentId) {
    status.textContent = t("settings.quotes.statusResetOpenFile");
    return;
  }
  if (readOnly) {
    status.textContent = t("settings.quotes.statusResetBlockedReadonly");
    return;
  }
  const settings = {
    quoteChar: "double",
    quoteMode: "minimal",
    quoteEscape: "double",
    quoteHeader: false,
    quoteBody: false,
    quoteColumns: [],
    quoteCells: [],
    noQuoteCells: [],
  };
  const before = quoteRulesSignature(currentQuoteRuleSettings());
  quotePolicyDraftDirty = false;
  const response = await fetch("/api/quote-settings", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ documentId, ...settings }),
  });
  const payload = await response.json();
  if (!response.ok) {
    status.textContent = tf("settings.quotes.statusResetFailed", { message: payload.error ?? "unknown error" });
    document.body.dataset.quotePolicyReset = "error";
    syncQuotePolicyControls();
    renderSettingsPanel();
    return;
  }
  quoteRulesImportPanel.hidden = true;
  quoteRulesImportText.value = "";
  document.body.dataset.quoteRulesImportPanel = "closed";
  document.body.dataset.quotePolicyReset = `${before}->${quoteRulesSignature(settings)}`;
  applyMutationPayload(payload, t("settings.quotes.statusReset"));
  syncQuoteRulesImportControls();
  syncQuotePolicyControls();
  updateFormatStatus();
  updateInspector();
  renderSettingsPanel();
  status.textContent = t("settings.quotes.statusReset");
}

async function applyLineEnding() {
  if (!documentId) {
    status.textContent = t("settings.policy.statusLineEndingOpenFile");
    return;
  }
  if (readOnly) {
    status.textContent = t("settings.policy.statusLineEndingBlockedReadonly");
    return;
  }
  const lineEnding = normalizeLineEndingName(lineEndingSelect.value);
  const response = await fetch("/api/line-ending", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ documentId, lineEnding }),
  });
  const payload = await response.json();
  if (!response.ok) {
    status.textContent = tf("settings.policy.statusLineEndingFailed", { message: payload.error ?? "unknown error" });
    return;
  }
  lineEndingDraftDirty = false;
  const label = lineEnding.toUpperCase();
  applyMutationPayload(payload, tf("settings.policy.statusLineEndingSet", { lineEnding: label }));
  if (metadata) {
    metadata.lineEnding = { name: lineEnding, sequence: lineEndingSequence(lineEnding), confidence: 1 };
  }
  syncLineEndingControls();
  updateFormatStatus();
  updateInspector();
  status.textContent = tf("settings.policy.statusLineEndingSet", { lineEnding: label });
  document.body.dataset.lineEndingPolicy = lineEnding;
}

async function toggleCellQuote() {
  if (!documentId) {
    status.textContent = t("settings.quotes.statusCellStateOpenFile");
    return;
  }
  if (readOnly) {
    status.textContent = t("settings.quotes.statusCellStateReadOnly");
    return;
  }
  if (selected.row >= sourceRowCount) {
    status.textContent = t("edit.status.aggregateRowsViewOnly");
    return;
  }
  const quoted = !shouldQuote(valueAt(selected.row, selected.col), selected.row, selected.col);
  const row = selectedSourceRow();
  const col = sourceColFor(selected.col);
  const response = await fetch("/api/cell-quote", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ documentId, row, col, quoted }),
  });
  const payload = await response.json();
  if (!response.ok) {
    status.textContent = tf("settings.quotes.statusCellStateFailed", { message: payload.error ?? "unknown error" });
    return;
  }
  applyMutationPayload(payload, t(quoted ? "settings.quotes.statusCellStateEnabled" : "settings.quotes.statusCellStateDisabled"));
  document.body.dataset.cellQuoteOverride = `${row}:${col}:${quoted ? "quote" : "no-quote"}`;
}

async function toggleQuoteRule(target, quoted = null) {
  if (!documentId) {
    status.textContent = t("settings.quotes.statusRulesOpenFile");
    return;
  }
  if (readOnly) {
    status.textContent = t("settings.quotes.statusRulesReadOnly");
    return;
  }
  const sourceCol = sourceColFor(selected.col);
  let nextQuoted = quoted;
  if (nextQuoted == null) {
    if (target === "header") nextQuoted = !Boolean(metadata?.dialect?.quoteHeader);
    if (target === "body") nextQuoted = !Boolean(metadata?.dialect?.quoteBody);
    if (target === "column") nextQuoted = !isSourceColumnQuoted(sourceCol);
  }
  const body = { documentId, target, quoted: Boolean(nextQuoted) };
  if (target === "column") {
    if (sourceCol < 0) {
      status.textContent = t("settings.quotes.statusSelectColumn");
      return;
    }
    body.col = sourceCol;
  }
  const response = await fetch("/api/quote-rule", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const payload = await response.json();
  if (!response.ok) {
    status.textContent = tf("settings.quotes.statusRuleFailed", { message: payload.error ?? "unknown error" });
    syncQuotePolicyControls();
    return;
  }
  applyMutationPayload(payload, tf("settings.quotes.statusRuleToggled", {
    target: quoteRuleLabel(target),
    state: t(nextQuoted ? "settings.quotes.ruleState.enabled" : "settings.quotes.ruleState.disabled"),
  }));
  document.body.dataset.quoteRuleOverride = `${target}:${target === "column" ? sourceCol : "*"}:${nextQuoted ? "quote" : "off"}`;
  syncQuotePolicyControls();
}

async function setSelectedCellQuoteOverrides(mode) {
  const labels = {
    quote: t("settings.quotes.quoteSelection"),
    "no-quote": t("settings.quotes.action.noQuoteSelection"),
    clear: t("settings.quotes.action.clearSelection"),
  };
  const label = labels[mode] ?? t("settings.quotes.quoteSelection");
  if (!documentId) {
    status.textContent = t("settings.quotes.statusSelectionOpenFile");
    return;
  }
  if (!ensureEditable(label)) return;
  const cells = selectedCellsForTransform();
  if (!cells) return;
  const selectedKeys = new Set(cells.map(quoteCellKey));
  const settings = currentQuoteRuleSettings();
  const nextSettings = {
    ...settings,
    quoteCells: settings.quoteCells.filter((cell) => !selectedKeys.has(quoteCellKey(cell))),
    noQuoteCells: settings.noQuoteCells.filter((cell) => !selectedKeys.has(quoteCellKey(cell))),
  };
  if (mode === "quote") {
    nextSettings.quoteCells.push(
      ...cells.filter((cell) => !quoteSettingsPreservesCell(settings, cell)),
    );
  } else if (mode === "no-quote") {
    nextSettings.noQuoteCells.push(...cells);
  }
  nextSettings.quoteCells = normalizeQuoteRuleCells(nextSettings.quoteCells);
  nextSettings.noQuoteCells = normalizeQuoteRuleCells(nextSettings.noQuoteCells);
  const signature = quoteRulesSignature(nextSettings);
  document.body.dataset.quoteSelection = `${mode}:${cells.length}:${signature}`;
  if (signature === quoteRulesSignature(settings)) {
    status.textContent = tf("settings.quotes.statusSelectionNoChange", { action: label });
    return;
  }
  const response = await fetch("/api/quote-settings", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ documentId, ...nextSettings }),
  });
  const payload = await response.json();
  if (!response.ok) {
    status.textContent = tf("settings.quotes.statusSelectionFailed", { action: label, message: payload.error ?? "unknown error" });
    document.body.dataset.quoteSelection = "error";
    return;
  }
  quotePolicyDraftDirty = false;
  applyMutationPayload(payload, tf("settings.quotes.statusSelectionApplied", { action: label, count: formatCount(cells.length) }));
  syncQuotePolicyControls();
}

async function applyActiveCellQuoteRule(mode) {
  const labels = {
    quote: t("settings.quotes.quoteCell"),
    "no-quote": t("settings.quotes.noQuoteCell"),
    clear: t("settings.quotes.clearCell"),
  };
  const label = labels[mode] || t("settings.quotes.action.quoteCell");
  if (!documentId) {
    status.textContent = t("settings.quotes.statusCellOpenFile");
    return;
  }
  if (readOnly) {
    status.textContent = tf("settings.quotes.statusCellBlockedReadonly", { action: label });
    return;
  }
  if (selected.row >= sourceRowCount || columns.length === 0) {
    status.textContent = t("settings.quotes.statusCellSelectSource");
    return;
  }
  const row = selectedSourceRow();
  const col = sourceColFor(selected.col);
  const key = `${row}:${col}`;
  const settings = currentQuoteRuleSettings();
  const nextSettings = {
    ...settings,
    quoteCells: settings.quoteCells.filter((cell) => quoteCellKey(cell) !== key),
    noQuoteCells: settings.noQuoteCells.filter((cell) => quoteCellKey(cell) !== key),
  };
  if (mode === "quote") {
    nextSettings.quoteCells.push({ row, col });
  } else if (mode === "no-quote") {
    nextSettings.noQuoteCells.push({ row, col });
  }
  nextSettings.quoteCells = normalizeQuoteRuleCells(nextSettings.quoteCells);
  nextSettings.noQuoteCells = normalizeQuoteRuleCells(nextSettings.noQuoteCells);
  const signature = quoteRulesSignature(nextSettings);
  document.body.dataset.quoteCellRule = `${mode}:${row}:${col}:${signature}`;
  if (signature === quoteRulesSignature(settings)) {
    status.textContent = tf("settings.quotes.statusCellNoChange", { action: label });
    return;
  }
  const response = await fetch("/api/quote-settings", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ documentId, ...nextSettings }),
  });
  const payload = await response.json();
  if (!response.ok) {
    status.textContent = tf("settings.quotes.statusCellFailed", { action: label, message: payload.error ?? "unknown error" });
    document.body.dataset.quoteCellRule = "error";
    syncQuotePolicyControls();
    return;
  }
  quotePolicyDraftDirty = false;
  applyMutationPayload(payload, tf("settings.quotes.statusCellApplied", { action: label, cell: quoteRuleCellLabel({ row, col }) }));
  syncQuotePolicyControls();
  updateFormatStatus();
  updateInspector();
  renderSettingsPanel();
}

async function applyCoordinateQuoteRule() {
  const mode = quoteRuleActionSelect.value;
  const labels = {
    quote: t("settings.quotes.action.quoteCellRule"),
    "no-quote": t("settings.quotes.action.noQuoteCellRule"),
    clear: t("settings.quotes.action.clearCellRule"),
  };
  const label = labels[mode] || t("settings.quotes.action.cellRule");
  if (!documentId) {
    status.textContent = t("settings.quotes.statusEditOpenFile");
    return;
  }
  if (readOnly) {
    status.textContent = tf("settings.quotes.statusActionReadOnly", { action: label });
    return;
  }
  const row = Number.parseInt(quoteRuleRowInput.value, 10) - 1;
  const col = Number.parseInt(quoteRuleColInput.value, 10) - 1;
  const maxSourceRow = sourceRowCount + dataStartRow - 1;
  const maxSourceCol = Math.max(0, allColumns.length - 1);
  if (!Number.isInteger(row) || !Number.isInteger(col) || row < 0 || col < 0 || row > maxSourceRow || col > maxSourceCol) {
    status.textContent = t("settings.quotes.statusValidCellRequired");
    document.body.dataset.quoteCoordinateRule = "invalid";
    return;
  }
  const key = `${row}:${col}`;
  const settings = currentQuoteRuleSettings();
  const nextSettings = {
    ...settings,
    quoteCells: settings.quoteCells.filter((cell) => quoteCellKey(cell) !== key),
    noQuoteCells: settings.noQuoteCells.filter((cell) => quoteCellKey(cell) !== key),
  };
  if (mode === "quote") {
    nextSettings.quoteCells.push({ row, col });
  } else if (mode === "no-quote") {
    nextSettings.noQuoteCells.push({ row, col });
  }
  nextSettings.quoteCells = normalizeQuoteRuleCells(nextSettings.quoteCells);
  nextSettings.noQuoteCells = normalizeQuoteRuleCells(nextSettings.noQuoteCells);
  const signature = quoteRulesSignature(nextSettings);
  document.body.dataset.quoteCoordinateRule = `${mode}:${row}:${col}:${signature}`;
  if (signature === quoteRulesSignature(settings)) {
    status.textContent = tf("settings.quotes.statusNoRulesChanged", { action: label });
    return;
  }
  const response = await fetch("/api/quote-settings", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ documentId, ...nextSettings }),
  });
  const payload = await response.json();
  if (!response.ok) {
    status.textContent = tf("settings.quotes.statusActionFailed", { action: label, message: payload.error ?? "unknown error" });
    document.body.dataset.quoteCoordinateRule = "error";
    syncQuotePolicyControls();
    return;
  }
  quotePolicyDraftDirty = false;
  applyMutationPayload(payload, tf("settings.quotes.statusCellRuleApplied", { action: label, cell: quoteRuleCellLabel({ row, col }) }));
  syncQuotePolicyControls();
  updateFormatStatus();
  updateInspector();
  renderSettingsPanel();
}

function resolveQuoteRuleColumn(value) {
  const raw = String(value || "").trim();
  if (!raw) return { error: t("settings.quotes.errorColumnRequired") };
  if (/^\d+$/.test(raw)) {
    const sourceCol = Number.parseInt(raw, 10) - 1;
    if (allColumns.some((column) => column.sourceCol === sourceCol)) return { col: sourceCol };
    return { error: t("settings.quotes.errorColumnInvalid") };
  }
  const matches = allColumns.filter((column) => String(column.name || "").trim().toLowerCase() === raw.toLowerCase());
  if (matches.length === 1) return { col: matches[0].sourceCol };
  if (matches.length > 1) return { error: t("settings.quotes.errorColumnAmbiguous") };
  return { error: t("settings.quotes.errorColumnInvalid") };
}

async function applyColumnQuoteRule() {
  const mode = quoteRuleColumnActionSelect.value;
  const label = mode === "clear" ? t("settings.quotes.action.clearColumnRule") : t("settings.quotes.action.quoteColumnRule");
  if (!documentId) {
    status.textContent = t("settings.quotes.statusEditOpenFile");
    return;
  }
  if (readOnly) {
    status.textContent = tf("settings.quotes.statusActionReadOnly", { action: label });
    return;
  }
  const resolved = resolveQuoteRuleColumn(quoteRuleColumnInput.value);
  if (resolved.error) {
    status.textContent = resolved.error;
    document.body.dataset.quoteColumnRule = "invalid";
    return;
  }
  const col = resolved.col;
  const settings = currentQuoteRuleSettings();
  const nextSettings = {
    ...settings,
    quoteColumns: settings.quoteColumns.filter((sourceCol) => sourceCol !== col),
  };
  if (mode === "quote") {
    nextSettings.quoteColumns.push(col);
  }
  nextSettings.quoteColumns = normalizeIntegerList(nextSettings.quoteColumns);
  const signature = quoteRulesSignature(nextSettings);
  document.body.dataset.quoteColumnRule = `${mode}:${col}:${signature}`;
  if (signature === quoteRulesSignature(settings)) {
    status.textContent = tf("settings.quotes.statusNoRulesChanged", { action: label });
    return;
  }
  const response = await fetch("/api/quote-settings", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ documentId, ...nextSettings }),
  });
  const payload = await response.json();
  if (!response.ok) {
    status.textContent = tf("settings.quotes.statusActionFailed", { action: label, message: payload.error ?? "unknown error" });
    document.body.dataset.quoteColumnRule = "error";
    syncQuotePolicyControls();
    return;
  }
  quotePolicyDraftDirty = false;
  applyMutationPayload(payload, tf("settings.quotes.statusColumnRuleApplied", { action: label, column: quoteRuleColumnLabel(col) }));
  syncQuotePolicyControls();
  updateFormatStatus();
  updateInspector();
  renderSettingsPanel();
}

function regexEscape(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function globToRegex(pattern) {
  return new RegExp(`^${String(pattern).split("*").map(regexEscape).join(".*")}$`, "i");
}

function quotePatternMatcher(pattern, matchMode, emptyMessage, regexMessage) {
  const raw = String(pattern || "").trim();
  if (!raw) return { error: emptyMessage };
  if (matchMode === "regex") {
    try {
      const expression = new RegExp(raw, "i");
      return { matcher: (value) => expression.test(value) };
    } catch {
      return { error: regexMessage };
    }
  }
  if (matchMode === "glob") {
    const expression = globToRegex(raw);
    return { matcher: (value) => expression.test(value) };
  }
  if (matchMode === "exact") {
    const needle = raw.toLowerCase();
    return { matcher: (value) => value.toLowerCase() === needle };
  }
  const needle = raw.toLowerCase();
  return { matcher: (value) => value.toLowerCase().includes(needle) };
}

function matchingQuoteRuleColumns(pattern, matchMode) {
  const compiled = quotePatternMatcher(
    pattern,
    matchMode,
    t("settings.quotes.errorColumnPatternRequired"),
    t("settings.quotes.errorColumnPatternRegex"),
  );
  if (compiled.error) return compiled;
  const columnsBySource = new Map();
  for (const column of allColumns) {
    const label = quoteRuleColumnLabel(column.sourceCol);
    if (compiled.matcher(label)) columnsBySource.set(column.sourceCol, column);
  }
  const columns = Array.from(columnsBySource.keys()).sort((left, right) => left - right);
  if (!columns.length) {
    return { error: t("settings.quotes.errorColumnPatternNoMatch") };
  }
  return { columns };
}

async function applyColumnPatternQuoteRule() {
  const action = quoteRuleColumnPatternActionSelect.value;
  const matchMode = quoteRuleColumnPatternModeSelect.value;
  const label = action === "clear" ? t("settings.quotes.action.clearColumnPatternRule") : t("settings.quotes.action.quoteColumnPatternRule");
  if (!documentId) {
    status.textContent = t("settings.quotes.statusEditOpenFile");
    return;
  }
  if (readOnly) {
    status.textContent = tf("settings.quotes.statusActionReadOnly", { action: label });
    return;
  }
  const matched = matchingQuoteRuleColumns(quoteRuleColumnPatternInput.value, matchMode);
  if (matched.error) {
    status.textContent = matched.error;
    document.body.dataset.quoteColumnPatternRule = "invalid";
    return;
  }
  const matchedColumns = new Set(matched.columns);
  const settings = currentQuoteRuleSettings();
  const nextSettings = {
    ...settings,
    quoteColumns: settings.quoteColumns.filter((sourceCol) => !matchedColumns.has(sourceCol)),
  };
  if (action === "quote") {
    nextSettings.quoteColumns.push(...matched.columns);
  }
  nextSettings.quoteColumns = normalizeIntegerList(nextSettings.quoteColumns);
  const signature = quoteRulesSignature(nextSettings);
  document.body.dataset.quoteColumnPatternRule = `${matchMode}:${action}:${matched.columns.join(",")}:${signature}`;
  if (signature === quoteRulesSignature(settings)) {
    status.textContent = tf("settings.quotes.statusNoRulesChanged", { action: label });
    return;
  }
  const response = await fetch("/api/quote-settings", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ documentId, ...nextSettings }),
  });
  const payload = await response.json();
  if (!response.ok) {
    status.textContent = tf("settings.quotes.statusActionFailed", { action: label, message: payload.error ?? "unknown error" });
    document.body.dataset.quoteColumnPatternRule = "error";
    syncQuotePolicyControls();
    return;
  }
  quotePolicyDraftDirty = false;
  applyMutationPayload(payload, tf("settings.quotes.statusColumnPatternApplied", { action: label, count: formatCount(matched.columns.length) }));
  syncQuotePolicyControls();
  updateFormatStatus();
  updateInspector();
  renderSettingsPanel();
}

function validateQuoteValuePattern(pattern, matchMode) {
  return quotePatternMatcher(
    pattern,
    matchMode,
    t("settings.quotes.errorValuePatternRequired"),
    t("settings.quotes.errorValuePatternRegex"),
  );
}

async function applyValuePatternQuoteRule(preview = false) {
  const action = quoteRuleValuePatternActionSelect.value;
  const matchMode = quoteRuleValuePatternModeSelect.value;
  const labels = {
    quote: t("settings.quotes.action.quoteValuePatternRule"),
    "no-quote": t("settings.quotes.action.noQuoteValuePatternRule"),
    clear: t("settings.quotes.action.clearValuePatternRule"),
  };
  const label = preview ? t("settings.quotes.action.previewValuePatternRule") : labels[action] || t("settings.quotes.action.valuePatternRule");
  if (!documentId) {
    status.textContent = t("settings.quotes.statusEditOpenFile");
    return;
  }
  if (!preview && readOnly) {
    status.textContent = tf("settings.quotes.statusActionReadOnly", { action: label });
    return;
  }
  const validation = validateQuoteValuePattern(quoteRuleValuePatternInput.value, matchMode);
  if (validation.error) {
    status.textContent = validation.error;
    document.body.dataset.quoteValuePatternRule = "invalid";
    return;
  }
  const response = await fetch("/api/quote-value-rule", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      documentId,
      pattern: quoteRuleValuePatternInput.value,
      matchMode,
      action,
      preview,
    }),
  });
  const payload = await response.json();
  document.body.dataset.quoteValuePatternRule = response.ok
    ? `${preview ? "preview" : matchMode}:${action}:${payload.matched}:${payload.scannedCells}:${payload.truncated ? "truncated" : "full"}`
    : "error";
  if (!response.ok) {
    status.textContent = tf("settings.quotes.statusActionFailed", { action: label, message: payload.error ?? "unknown error" });
    syncQuotePolicyControls();
    return;
  }
  const limitNote = payload.truncated
    ? tf("settings.quotes.statusValuePatternLimit", {
      verb: preview ? t("common.previewed") : t("common.applied"),
      limit: formatCount(payload.limit),
    })
    : "";
  const message = payload.matched > 0
    ? tf("settings.quotes.statusValuePatternMatched", {
      action: label,
      matched: formatCount(payload.matched),
      scanned: formatCount(payload.scannedCells),
      limit: limitNote,
    })
    : tf("settings.quotes.statusValuePatternNoMatch", { action: label });
  if (preview) {
    status.textContent = message;
    document.body.dataset.quoteValuePatternPreview = document.body.dataset.quoteValuePatternRule;
    syncQuotePolicyControls();
    return;
  }
  quotePolicyDraftDirty = false;
  applyMutationPayload(payload, message);
  syncQuotePolicyControls();
  updateFormatStatus();
  updateInspector();
  renderSettingsPanel();
}

function quoteCellsForSourceRowRange(startValue, endValue, maxCells = 50_000) {
  const startRow = Number.parseInt(startValue, 10) - 1;
  const endRow = Number.parseInt(endValue, 10) - 1;
  const maxSourceRow = sourceRowCount + dataStartRow - 1;
  if (!Number.isInteger(startRow) || !Number.isInteger(endRow) || startRow < 0 || endRow < 0 || startRow > endRow || endRow > maxSourceRow) {
    return { error: t("settings.quotes.errorRowRangeInvalid") };
  }
  const sourceColumns = normalizeIntegerList(allColumns.map((column) => column.sourceCol));
  if (!sourceColumns.length) {
    return { error: t("settings.quotes.errorRowColumnsRequired") };
  }
  const scanCells = (endRow - startRow + 1) * sourceColumns.length;
  if (scanCells > maxCells) {
    return { error: tf("settings.quotes.errorRowLimit", { limit: formatCount(maxCells) }) };
  }
  const cells = [];
  for (let row = startRow; row <= endRow; row++) {
    for (const col of sourceColumns) {
      cells.push({ row, col });
    }
  }
  return { cells, startRow, endRow };
}

async function applyRowRangeQuoteRule() {
  const action = quoteRuleRowActionSelect.value;
  const labels = {
    quote: t("settings.quotes.action.quoteRowRangeRule"),
    "no-quote": t("settings.quotes.action.noQuoteRowRangeRule"),
    clear: t("settings.quotes.action.clearRowRangeRule"),
  };
  const label = labels[action] || t("settings.quotes.action.rowRangeRule");
  if (!documentId) {
    status.textContent = t("settings.quotes.statusEditOpenFile");
    return;
  }
  if (readOnly) {
    status.textContent = tf("settings.quotes.statusActionReadOnly", { action: label });
    return;
  }
  const range = quoteCellsForSourceRowRange(quoteRuleRowStartInput.value, quoteRuleRowEndInput.value);
  if (range.error) {
    status.textContent = range.error;
    document.body.dataset.quoteRowRangeRule = "invalid";
    return;
  }
  const matchedKeys = new Set(range.cells.map(quoteCellKey));
  const settings = currentQuoteRuleSettings();
  const nextSettings = {
    ...settings,
    quoteCells: settings.quoteCells.filter((cell) => !matchedKeys.has(quoteCellKey(cell))),
    noQuoteCells: settings.noQuoteCells.filter((cell) => !matchedKeys.has(quoteCellKey(cell))),
  };
  if (action === "quote") {
    nextSettings.quoteCells.push(
      ...range.cells.filter((cell) => !quoteSettingsPreservesCell(settings, cell)),
    );
  } else if (action === "no-quote") {
    nextSettings.noQuoteCells.push(...range.cells);
  }
  nextSettings.quoteCells = normalizeQuoteRuleCells(nextSettings.quoteCells);
  nextSettings.noQuoteCells = normalizeQuoteRuleCells(nextSettings.noQuoteCells);
  const signature = quoteRulesSignature(nextSettings);
  document.body.dataset.quoteRowRangeRule = `${action}:${range.startRow}-${range.endRow}:${range.cells.length}:${signature}`;
  if (signature === quoteRulesSignature(settings)) {
    status.textContent = tf("settings.quotes.statusNoRulesChanged", { action: label });
    return;
  }
  const response = await fetch("/api/quote-settings", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ documentId, ...nextSettings }),
  });
  const payload = await response.json();
  if (!response.ok) {
    status.textContent = tf("settings.quotes.statusActionFailed", { action: label, message: payload.error ?? "unknown error" });
    document.body.dataset.quoteRowRangeRule = "error";
    syncQuotePolicyControls();
    return;
  }
  quotePolicyDraftDirty = false;
  applyMutationPayload(payload, tf("settings.quotes.statusRowRangeApplied", { action: label, count: formatCount(range.cells.length) }));
  syncQuotePolicyControls();
  updateFormatStatus();
  updateInspector();
  renderSettingsPanel();
}

function quoteCellKey(cell) {
  return `${cell.row}:${cell.col}`;
}

function quoteSettingsPreservesCell(settings, cell) {
  const hasHeader = Boolean(metadata?.dialect?.hasHeader);
  const bodyRow = !hasHeader || cell.row > 0;
  if (hasHeader && settings.quoteHeader && cell.row === 0) return true;
  if (settings.quoteBody && bodyRow) return true;
  if (bodyRow && settings.quoteColumns.includes(cell.col)) return true;
  return settings.quoteCells.some((quotedCell) => quotedCell.row === cell.row && quotedCell.col === cell.col);
}

function quoteRuleLabel(target) {
  if (target === "header") return t("settings.quotes.ruleTarget.header");
  if (target === "body") return t("settings.quotes.ruleTarget.body");
  return t("settings.quotes.ruleTarget.column");
}

function exportQuoteRules() {
  if (!metadata?.dialect) {
    status.textContent = t("settings.quotes.statusExportOpenFile");
    return;
  }
  const settings = currentQuoteRuleSettings();
  const payload = {
    kind: quoteRulesExportKind,
    version: 1,
    exportedAt: new Date().toISOString(),
    ...settings,
  };
  const text = `${JSON.stringify(payload, null, 2)}\n`;
  window.__opencsvLastQuoteRulesExportText = text;
  document.body.dataset.quoteRulesExport = quoteRulesSignature(settings);
  document.body.dataset.quoteRulesExportPreview = text.slice(0, 500);
  triggerDownload(text, "opencsv-quote-rules.json", "application/json;charset=utf-8");
  status.textContent = tf("settings.quotes.statusExported", { summary: quoteRulesSummary(settings) });
}

function showQuoteRulesImportPanel() {
  openSettingsPanel();
  quoteRulesImportPanel.hidden = false;
  quoteRulesImportText.value = "";
  document.body.dataset.quoteRulesImportPanel = "open";
  syncQuoteRulesImportControls();
  quoteRulesImportText.focus();
}

function cancelQuoteRulesImport() {
  quoteRulesImportPanel.hidden = true;
  quoteRulesImportText.value = "";
  document.body.dataset.quoteRulesImportPanel = "closed";
  syncQuoteRulesImportControls();
}

function syncQuoteRulesImportControls() {
  if (!quoteRulesImportText) return;
  applyQuoteRulesImportButton.disabled = quoteRulesImportText.value.trim() === "";
}

async function applyQuoteRulesImport() {
  if (!documentId) {
    status.textContent = t("settings.quotes.statusImportOpenFile");
    return;
  }
  if (readOnly) {
    status.textContent = t("settings.quotes.statusImportReadOnly");
    return;
  }
  try {
    const settings = parseQuoteRulesImport(quoteRulesImportText.value);
    const response = await fetch("/api/quote-settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ documentId, ...settings }),
    });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error ?? "quote import failed");
    quotePolicyDraftDirty = false;
    quoteRulesImportPanel.hidden = true;
    quoteRulesImportText.value = "";
    document.body.dataset.quoteRulesImport = quoteRulesSignature(settings);
    document.body.dataset.quoteRulesImportPanel = "closed";
    applyMutationPayload(payload, tf("settings.quotes.statusImported", { summary: quoteRulesSummary(settings) }));
    syncQuotePolicyControls();
  } catch (error) {
    status.textContent = tf("settings.quotes.statusImportFailed", { message: error.message });
    document.body.dataset.quoteRulesImport = "error";
  }
  syncQuoteRulesImportControls();
}

function currentQuoteRuleSettings() {
  const dialect = metadata?.dialect ?? {};
  return {
    quoteChar: quoteCharValue(dialect),
    quoteMode: quoteModeValue(dialect),
    quoteEscape: quoteEscapeValue(dialect),
    quoteHeader: Boolean(dialect.quoteHeader),
    quoteBody: Boolean(dialect.quoteBody),
    quoteColumns: normalizeIntegerList(dialect.quoteColumns),
    quoteCells: normalizeQuoteRuleCells(dialect.quoteCells),
    noQuoteCells: normalizeQuoteRuleCells(dialect.noQuoteCells),
  };
}

function parseQuoteRulesImport(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("invalid JSON");
  }
  const source = parsed?.rules && typeof parsed.rules === "object" ? parsed.rules : parsed;
  if (!source || typeof source !== "object" || Array.isArray(source)) {
    throw new Error("missing quote rules object");
  }
  return {
    quoteChar: normalizeQuoteRuleChar(source.quoteChar),
    quoteMode: normalizeQuoteRuleMode(source.quoteMode),
    quoteEscape: normalizeQuoteRuleEscape(source.quoteEscape),
    quoteHeader: normalizeQuoteRuleBoolean(source.quoteHeader),
    quoteBody: normalizeQuoteRuleBoolean(source.quoteBody),
    quoteColumns: normalizeIntegerList(source.quoteColumns),
    quoteCells: normalizeQuoteRuleCells(source.quoteCells),
    noQuoteCells: normalizeQuoteRuleCells(source.noQuoteCells),
  };
}

function normalizeQuoteRuleMode(value) {
  const mode = String(value || "manual").toLowerCase().trim();
  return ["minimal", "always", "never", "manual"].includes(mode) ? mode : "manual";
}

function normalizeQuoteRuleChar(value) {
  const raw = String(value ?? "double").toLowerCase().trim();
  if (raw === "'" || raw === "single") return "single";
  if (raw === "" || raw === "none") return "none";
  return "double";
}

function normalizeQuoteRuleEscape(value) {
  return normalizeQuoteEscapeValue(value);
}

function normalizeQuoteRuleBoolean(value) {
  if (value === true) return true;
  if (value === false || value == null) return false;
  if (typeof value === "string") {
    return ["true", "1", "yes", "on"].includes(value.toLowerCase().trim());
  }
  return Boolean(value);
}

function normalizeIntegerList(values) {
  if (!Array.isArray(values)) return [];
  return Array.from(new Set(
    values
      .map((value) => Number.parseInt(value, 10))
      .filter((value) => Number.isInteger(value) && value >= 0),
  )).sort((left, right) => left - right);
}

function normalizeQuoteRuleCells(values) {
  if (!Array.isArray(values)) return [];
  const seen = new Set();
  const cells = [];
  for (const value of values) {
    const row = Number.parseInt(value?.row, 10);
    const col = Number.parseInt(value?.col, 10);
    if (!Number.isInteger(row) || !Number.isInteger(col) || row < 0 || col < 0) continue;
    const key = `${row}:${col}`;
    if (seen.has(key)) continue;
    seen.add(key);
    cells.push({ row, col });
  }
  return cells.sort((left, right) => left.row === right.row ? left.col - right.col : left.row - right.row);
}

function formatPresetQuoteSettings(preset) {
  return {
    quoteChar: normalizeQuoteRuleChar(preset?.quoteChar),
    quoteMode: ["minimal", "always", "never", "manual"].includes(String(preset?.quoteMode || "").toLowerCase())
      ? String(preset.quoteMode).toLowerCase()
      : "minimal",
    quoteEscape: normalizeQuoteEscapeValue(preset?.quoteEscape),
    quoteHeader: normalizeQuoteRuleBoolean(preset?.quoteHeader),
    quoteBody: normalizeQuoteRuleBoolean(preset?.quoteBody),
    quoteColumns: normalizeIntegerList(preset?.quoteColumns),
    quoteCells: normalizeQuoteRuleCells(preset?.quoteCells),
    noQuoteCells: normalizeQuoteRuleCells(preset?.noQuoteCells),
  };
}

function formatPresetQuoteRuleCount(preset) {
  const settings = formatPresetQuoteSettings(preset);
  return (
    (settings.quoteHeader ? 1 : 0) +
    (settings.quoteBody ? 1 : 0) +
    settings.quoteColumns.length +
    settings.quoteCells.length +
    settings.noQuoteCells.length
  );
}

function quoteRulesSignature(settings) {
  return [
    settings.quoteMode,
    settings.quoteChar,
    normalizeQuoteEscapeValue(settings.quoteEscape),
    settings.quoteHeader ? "header" : "no-header",
    settings.quoteBody ? "body" : "no-body",
    `cols:${settings.quoteColumns.join(",")}`,
    `quote:${settings.quoteCells.map((cell) => `${cell.row}:${cell.col}`).join(",")}`,
    `no:${settings.noQuoteCells.map((cell) => `${cell.row}:${cell.col}`).join(",")}`,
  ].join("|");
}

function quoteRulesSummary(settings) {
  const parts = [tf("settings.quotes.summaryBase", {
    mode: quotePolicyOptionLabel("mode", quoteModeValue({ quoteMode: settings.quoteMode })),
    character: quotePolicyOptionLabel("char", quoteCharValue({ quoteChar: settings.quoteChar })),
    escape: quotePolicyOptionLabel("escape", quoteEscapeValue({ quoteEscape: normalizeQuoteEscapeValue(settings.quoteEscape) })),
  })];
  if (settings.quoteHeader) parts.push(t("settings.quotes.summaryHeader"));
  if (settings.quoteBody) parts.push(t("settings.quotes.summaryBody"));
  if (settings.quoteColumns.length) parts.push(tf("settings.quotes.summaryColumns", { count: formatCount(settings.quoteColumns.length) }));
  if (settings.quoteCells.length) parts.push(tf("settings.quotes.summaryQuotedCells", { count: formatCount(settings.quoteCells.length) }));
  if (settings.noQuoteCells.length) parts.push(tf("settings.quotes.summaryNoQuoteCells", { count: formatCount(settings.noQuoteCells.length) }));
  return parts.join(", ");
}

function renderQuoteRuleList() {
  if (!quoteRuleList) return;
  quoteRuleList.replaceChildren();
  if (!documentId) {
    quoteRuleList.append(emptyQuoteRuleNode(t("settings.quotes.empty.openFile")));
    document.body.dataset.quoteRuleList = "closed";
    return;
  }
  const settings = currentQuoteRuleSettings();
  const totalItems = quoteRuleItemCount(settings);
  const items = activeQuoteRuleItems(settings, quoteRuleListRenderLimit);
  document.body.dataset.quoteRuleList = String(totalItems);
  document.body.dataset.quoteRuleListRendered = String(items.length);
  if (!totalItems) {
    quoteRuleList.append(emptyQuoteRuleNode(t("settings.quotes.empty.noRules")));
    return;
  }
  for (const item of items) {
    const row = document.createElement("div");
    row.className = "quote-rule-item";
    row.dataset.ruleKind = item.kind;
    row.dataset.ruleKey = item.key;

    const meta = document.createElement("div");
    const title = document.createElement("strong");
    title.textContent = item.title;
    const detail = document.createElement("span");
    detail.textContent = item.detail;
    meta.append(title, detail);

    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = t("settings.quotes.removeRule");
    remove.disabled = readOnly;
    remove.addEventListener("click", () => removeQuoteRule(item));
    row.append(meta, remove);
    quoteRuleList.append(row);
  }
  if (totalItems > items.length) {
    quoteRuleList.append(emptyQuoteRuleNode(tf("settings.quotes.empty.showingFirst", {
      shown: formatCount(items.length),
      total: formatCount(totalItems),
    })));
  }
}

function emptyQuoteRuleNode(message) {
  const node = document.createElement("div");
  node.className = "quote-rule-empty";
  node.textContent = message;
  return node;
}

function quoteRuleItemCount(settings) {
  return (
    (settings.quoteHeader ? 1 : 0) +
    (settings.quoteBody ? 1 : 0) +
    settings.quoteColumns.length +
    settings.quoteCells.length +
    settings.noQuoteCells.length
  );
}

function activeQuoteRuleItems(settings, limit = Number.POSITIVE_INFINITY) {
  const items = [];
  const pushItem = (item) => {
    if (items.length < limit) items.push(item);
  };
  if (settings.quoteHeader) {
    pushItem({
      kind: "header",
      key: "header",
      title: t("settings.quotes.item.headerTitle"),
      detail: t("settings.quotes.item.headerDetail"),
    });
    if (items.length >= limit) return items;
  }
  if (settings.quoteBody) {
    pushItem({
      kind: "body",
      key: "body",
      title: t("settings.quotes.item.bodyTitle"),
      detail: t("settings.quotes.item.bodyDetail"),
    });
    if (items.length >= limit) return items;
  }
  for (const col of settings.quoteColumns) {
    const column = quoteRuleColumnLabel(col);
    pushItem({
      kind: "column",
      key: String(col),
      col,
      title: tf("settings.quotes.item.columnTitle", { column }),
      detail: tf("settings.quotes.item.columnDetail", { column: formatCount(col + 1) }),
    });
    if (items.length >= limit) return items;
  }
  for (const cell of settings.quoteCells) {
    const label = quoteRuleCellLabel(cell);
    pushItem({
      kind: "cell",
      key: quoteCellKey(cell),
      cell,
      title: tf("settings.quotes.item.cellTitle", { cell: label }),
      detail: tf("settings.quotes.item.cellDetail", { cell: label }),
    });
    if (items.length >= limit) return items;
  }
  for (const cell of settings.noQuoteCells) {
    const label = quoteRuleCellLabel(cell);
    pushItem({
      kind: "no-cell",
      key: quoteCellKey(cell),
      cell,
      title: tf("settings.quotes.item.noCellTitle", { cell: label }),
      detail: tf("settings.quotes.item.cellDetail", { cell: label }),
    });
    if (items.length >= limit) return items;
  }
  return items;
}

function quoteRuleColumnLabel(sourceCol) {
  const column = allColumns.find((candidate) => candidate.sourceCol === sourceCol);
  return column?.name ? `${column.name}` : tf("settings.quotes.columnFallback", { number: formatCount(sourceCol + 1) });
}

function quoteRuleCellLabel(cell) {
  return tf("settings.quotes.cellLabel", {
    row: formatCount(cell.row + 1),
    column: formatCount(cell.col + 1),
  });
}

async function removeQuoteRule(item) {
  if (!documentId) {
    status.textContent = t("settings.quotes.statusRulesOpenFile");
    return;
  }
  if (readOnly) {
    status.textContent = t("settings.quotes.statusRemoveBlockedReadonly");
    return;
  }
  const settings = currentQuoteRuleSettings();
  const nextSettings = {
    ...settings,
    quoteColumns: [...settings.quoteColumns],
    quoteCells: [...settings.quoteCells],
    noQuoteCells: [...settings.noQuoteCells],
  };
  if (item.kind === "header") nextSettings.quoteHeader = false;
  if (item.kind === "body") nextSettings.quoteBody = false;
  if (item.kind === "column") {
    nextSettings.quoteColumns = nextSettings.quoteColumns.filter((col) => col !== item.col);
  }
  if (item.kind === "cell") {
    nextSettings.quoteCells = nextSettings.quoteCells.filter((cell) => quoteCellKey(cell) !== item.key);
  }
  if (item.kind === "no-cell") {
    nextSettings.noQuoteCells = nextSettings.noQuoteCells.filter((cell) => quoteCellKey(cell) !== item.key);
  }
  document.body.dataset.quoteRuleRemove = `${item.kind}:${item.key}`;
  const response = await fetch("/api/quote-settings", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ documentId, ...nextSettings }),
  });
  const payload = await response.json();
  if (!response.ok) {
    status.textContent = tf("settings.quotes.statusRemoveFailed", { message: payload.error ?? "unknown error" });
    document.body.dataset.quoteRuleRemove = "error";
    syncQuotePolicyControls();
    return;
  }
  quotePolicyDraftDirty = false;
  applyMutationPayload(payload, tf("settings.quotes.statusRemoved", { rule: item.title }));
  syncQuotePolicyControls();
  updateFormatStatus();
  updateInspector();
  renderSettingsPanel();
}

function normalizeFormatRules(rules) {
  if (!Array.isArray(rules)) return [];
  const normalized = [];
  for (const rule of rules) {
    const item = normalizeFormatRule(rule);
    if (item && !normalized.some((existing) => formatRuleKey(existing) === formatRuleKey(item))) {
      normalized.push(item);
    }
  }
  return normalized.slice(0, 12);
}

function normalizeFormatRule(rule) {
  const pattern = typeof rule === "string" ? rule : rule?.pattern;
  if (typeof pattern !== "string" || pattern.trim() === "") return null;
  return { pattern: pattern.trim() };
}

function formatRuleKey(rule) {
  return rule.pattern.toLowerCase();
}

function formatRuleTarget(pattern) {
  const lower = pattern.trim().toLowerCase();
  if (lower.startsWith("path:")) return "path";
  if (lower.startsWith("content:")) return "content";
  return "name";
}

function formatRulePattern(pattern) {
  return pattern.replace(/^(name|path|content):/i, "").trim();
}

function defaultFormatRulePattern(path = metadata?.path || pathInput.value.trim()) {
  const name = fileNameFromPath(path);
  const dot = name.lastIndexOf(".");
  if (dot > 0 && dot < name.length - 1) return `*.${name.slice(dot + 1)}`;
  return name ? `name:${name}` : "";
}

function updateFormatRulePlaceholder(path = metadata?.path || pathInput.value.trim()) {
  const pattern = defaultFormatRulePattern(path);
  if (pattern) formatRuleInput.placeholder = pattern;
}

async function matchingFormatPresetForPath(path) {
  const pathMatch = findMatchingFormatPreset(path, "");
  if (pathMatch) return pathMatch;
  if (!formatPresets().some((preset) => preset.rules?.some((rule) => formatRuleTarget(rule.pattern) === "content"))) {
    return null;
  }
  const sample = await fileSampleForRules(path);
  if (sample === null) return null;
  return findMatchingFormatPreset(path, sample);
}

function findMatchingFormatPreset(path, sample) {
  const basename = fileNameFromPath(path).toLowerCase();
  const normalizedPath = path.replace(/\\/g, "/").toLowerCase();
  const normalizedSample = sample.toLowerCase();
  for (const preset of formatPresets()) {
    for (const rule of preset.rules ?? []) {
      const target = formatRuleTarget(rule.pattern);
      const pattern = formatRulePattern(rule.pattern);
      if (!pattern) continue;
      if (target === "content") {
        if (normalizedSample && normalizedSample.includes(pattern.toLowerCase())) {
          return { preset, rule };
        }
        continue;
      }
      const value = target === "path" ? normalizedPath : basename;
      if (matchesFormatRuleValue(value, pattern.toLowerCase())) {
        return { preset, rule };
      }
    }
  }
  return null;
}

function matchesFormatRuleValue(value, pattern) {
  if (pattern.includes("*") || pattern.includes("?")) {
    return globToRegExp(pattern).test(value);
  }
  return value === pattern || value.includes(pattern);
}

function globToRegExp(pattern) {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i");
}

async function fileSampleForRules(path) {
  try {
    const response = await fetch("/api/file-sample", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path, maxBytes: formatRuleSampleBytes }),
    });
    const payload = await response.json();
    if (!response.ok) return null;
    return payload.sample ?? "";
  } catch {
    return null;
  }
}

function formatPresetID(preset) {
  const parts = [
    preset.delimiter === "\t" ? "tab" : preset.delimiter,
    preset.hasHeader ? "header" : "no-header",
    (preset.encodingName || "utf-8").toLowerCase(),
    normalizeLineEndingName(preset.lineEndingName),
    preset.quoteChar || "double",
    preset.quoteMode || "minimal",
    normalizeQuoteEscapeValue(preset.quoteEscape),
  ];
  const headerColumns = normalizeHeaderColumns(preset.headerColumns);
  if (headerColumns > 0) parts.splice(2, 0, `hcols${headerColumns}`);
  return parts.join(":");
}

function formatPresetName(preset) {
  const delimiter = preset.delimiterName || (preset.delimiter === "\t" ? "tab" : preset.delimiter);
  const lineEnding = normalizeLineEndingName(preset.lineEndingName).toUpperCase();
  return `${delimiterLabel({ delimiter: preset.delimiter, delimiterName: delimiter })} · ${formatPresetHeaderLabel(preset)} · ${(preset.encodingName || "UTF-8").toUpperCase()} · ${lineEnding} · ${quoteModeValue(preset)} ${quoteCharLabel(preset)} ${quoteEscapeLabel(preset)}`;
}

function formatPresetPreview(preset) {
  return `${preset.delimiter === "\t" ? "\\t" : preset.delimiter}|${preset.hasHeader ? "header" : "no-header"}|hcols:${normalizeHeaderColumns(preset.headerColumns)}|${preset.encodingName || "utf-8"}|${normalizeLineEndingName(preset.lineEndingName)}|${preset.quoteMode || "minimal"}|${preset.quoteChar || "double"}|${normalizeQuoteEscapeValue(preset.quoteEscape)}|qr:${formatPresetQuoteRuleCount(preset)}`;
}

function formatPresetHeaderLabel(preset) {
  const headerColumns = normalizeHeaderColumns(preset.headerColumns);
  const columnLabel = headerColumns === 1 ? "1 Header Col" : `${headerColumns} Header Cols`;
  if (preset.hasHeader && headerColumns > 0) return `Header Row + ${columnLabel}`;
  if (preset.hasHeader) return "Header";
  if (headerColumns > 0) return columnLabel;
  return "No header";
}

function quoteLabel(value, displayRow = selected.row, visibleCol = selected.col) {
  if (suppressesQuote(displayRow, visibleCol)) return t("inspector.quote.manualNoQuote");
  if (!shouldQuote(value, displayRow, visibleCol)) return t("inspector.quote.noQuoteNeeded");
  return preservesQuote(displayRow, visibleCol) ? t("inspector.quote.preserve") : t("inspector.quote.willQuote");
}

function normalizeCellSeparatorToken(value) {
  const token = String(value ?? "");
  return token.length ? token : defaultCellSeparatorToken;
}

function setCellSeparatorToken(value, persist = true) {
  cellSeparatorToken = normalizeCellSeparatorToken(value);
  if (cellSeparatorInput) cellSeparatorInput.value = cellSeparatorToken;
  if (persist) localStorage.setItem(cellSeparatorStorageKey, cellSeparatorToken);
  syncCellSeparatorState();
}

function updateCellSeparatorFromInput() {
  cellSeparatorToken = normalizeCellSeparatorToken(cellSeparatorInput.value);
  localStorage.setItem(cellSeparatorStorageKey, cellSeparatorToken);
  syncCellSeparatorState();
}

function selectedCellSeparator() {
  if (cellSeparatorInput) {
    cellSeparatorToken = normalizeCellSeparatorToken(cellSeparatorInput.value);
  }
  syncCellSeparatorState();
  return parseCellSeparatorToken(cellSeparatorToken);
}

function parseCellSeparatorToken(token) {
  const value = normalizeCellSeparatorToken(token);
  const alias = value.trim().toLowerCase();
  if (alias === "space" || value === "\\s") return " ";
  if (alias === "tab" || value === "\\t") return "\t";
  if (alias === "newline" || alias === "linefeed" || value === "\\n") return "\n";
  return value;
}

function printableCellSeparator(separator) {
  if (separator === " ") return "space";
  if (separator === "\t") return "\\t";
  if (separator === "\n") return "\\n";
  return String(separator ?? "");
}

function syncCellSeparatorState() {
  const separator = parseCellSeparatorToken(cellSeparatorToken);
  document.body.dataset.cellSeparatorToken = cellSeparatorToken;
  document.body.dataset.cellSeparator = printableCellSeparator(separator);
  document.body.dataset.cellSeparatorLength = String(separator.length);
}

function syncCellValuePanel() {
  const key = selectedCellKey();
  const value = documentId ? valueAt(selected.row, selected.col) : "";
  const aggregate = Boolean(aggregateRowAt(selected.row));
  if (key !== cellValueInputKey || !cellValueInputDirty) {
    cellValueInput.value = value;
    cellValueInputKey = key;
    cellValueInputDirty = false;
  }
  const disabled = !documentId || readOnly || aggregate;
  const panelValue = cellValueInputDirty && key === cellValueInputKey ? cellValueInput.value : value;
  cellValueInput.disabled = disabled;
  applyCellValueButton.disabled = disabled || !cellValueInputDirty;
  revertCellValueButton.disabled = disabled || !cellValueInputDirty;
  openCellValueDialogButton.disabled = !documentId;
  syncCellValueStats(panelValue);
  syncCellValueEditorSize();
  syncCellLinkState(panelValue);
  syncCellValueDialog();
}

function cellValueSummary(value) {
  const text = String(value ?? "");
  const chars = Array.from(text).length;
  const lines = text.length ? text.split(/\r\n|\r|\n/).length : 1;
  return {
    chars,
    lines,
    label: tf("inspector.cellStats", {
      chars: formatCount(chars),
      lines: formatCount(lines),
      charLabel: chars === 1 ? t("inspector.charSingular") : t("inspector.charPlural"),
      lineLabel: lines === 1 ? t("inspector.lineSingular") : t("inspector.linePlural"),
    }),
  };
}

function syncCellValueStats(value) {
  const summary = cellValueSummary(value);
  cellValueStats.textContent = summary.label;
  document.body.dataset.cellValueChars = String(summary.chars);
  document.body.dataset.cellValueLines = String(summary.lines);
  document.body.dataset.cellValueDirty = cellValueInputDirty ? "true" : "false";
}

function syncCellValueEditorSize() {
  cellValueInput.classList.toggle("expanded", cellValueExpanded);
  toggleCellValueLargeButton.textContent = cellValueExpanded ? t("inspector.collapse") : t("inspector.expand");
  toggleCellValueLargeButton.setAttribute("aria-pressed", cellValueExpanded ? "true" : "false");
  document.body.dataset.cellValueExpanded = cellValueExpanded ? "true" : "false";
  cellValueInput.style.height = "auto";
  const maxHeight = cellValueExpanded ? 360 : 220;
  const desiredHeight = Math.max(128, Math.min(maxHeight, cellValueInput.scrollHeight + 2));
  cellValueInput.style.height = `${desiredHeight}px`;
  cellValueInput.style.overflowY = cellValueInput.scrollHeight > maxHeight ? "auto" : "hidden";
}

function toggleCellValueLarge() {
  cellValueExpanded = !cellValueExpanded;
  syncCellValueEditorSize();
}

function cellValueEditorDisabled() {
  return !documentId || readOnly || Boolean(aggregateRowAt(selected.row));
}

function syncCellValueDraft(value, source = "panel") {
  cellValueInputDirty = true;
  cellValueInput.value = value;
  const disabled = cellValueEditorDisabled();
  applyCellValueButton.disabled = disabled;
  revertCellValueButton.disabled = disabled;
  syncCellValueStats(value);
  syncCellValueEditorSize();
  syncCellLinkState(value);
  if (cellValueDialogOpen) {
    if (source !== "dialog") cellValueDialogInput.value = value;
    syncCellValueDialog();
  }
}

function openCellValueDialog() {
  if (!documentId) {
    status.textContent = t("inspector.status.openCsvFirst");
    return;
  }
  cellValueDialogOpen = true;
  cellValueDialog.hidden = false;
  document.body.dataset.cellValueDialog = "open";
  cellValueDialogInput.value = cellValueInput.value;
  syncCellValueDialog();
  cellValueDialogInput.focus();
  cellValueDialogInput.select();
}

function closeCellValueDialog() {
  if (!cellValueDialogOpen && cellValueDialog.hidden) return;
  cellValueDialogOpen = false;
  cellValueDialog.hidden = true;
  document.body.dataset.cellValueDialog = "closed";
  cellValueInput.focus();
}

function syncCellValueDialog() {
  document.body.dataset.cellValueDialog = cellValueDialogOpen ? "open" : "closed";
  if (!cellValueDialogOpen) return;
  if (document.activeElement !== cellValueDialogInput || !cellValueInputDirty) {
    cellValueDialogInput.value = cellValueInput.value;
  }
  const disabled = cellValueEditorDisabled();
  const summary = cellValueSummary(cellValueDialogInput.value);
  cellValueDialogStats.textContent = summary.label;
  cellValueDialogInput.disabled = disabled;
  applyCellValueDialogButton.disabled = disabled || !cellValueInputDirty;
  revertCellValueDialogButton.disabled = disabled || !cellValueInputDirty;
  document.body.dataset.cellValueDialogChars = String(summary.chars);
  document.body.dataset.cellValueDialogLines = String(summary.lines);
  document.body.dataset.cellValueDialogDirty = cellValueInputDirty ? "true" : "false";
}

function revertCellValueInput() {
  if (!cellValueInputDirty) return;
  const value = documentId ? valueAt(selected.row, selected.col) : "";
  cellValueInput.value = value;
  cellValueInputDirty = false;
  applyCellValueButton.disabled = true;
  revertCellValueButton.disabled = true;
  syncCellValueStats(value);
  syncCellValueEditorSize();
  syncCellLinkState(value);
  if (cellValueDialogOpen) {
    cellValueDialogInput.value = value;
    syncCellValueDialog();
  }
  status.textContent = t("cell.status.editReverted");
}

function syncCellLinkState(value) {
  const link = analyzeCellLink(value);
  syncCellLinkAudit(link);
  if (link.href) {
    openCellLink.href = link.href;
    openCellLink.title = `${link.protocol.toUpperCase()} ${link.target}`;
    openCellLink.setAttribute("aria-disabled", "false");
    openCellLink.classList.remove("disabled");
  } else {
    openCellLink.removeAttribute("href");
    openCellLink.title = link.status === "blocked" ? linkUnavailableMessage(link) : "No link";
    openCellLink.setAttribute("aria-disabled", "true");
    openCellLink.classList.add("disabled");
  }
}

function syncCellLinkAudit(link) {
  const statusValue = link.status || "none";
  document.body.dataset.cellLinkStatus = statusValue;
  document.body.dataset.cellLinkProtocol = link.protocol || "";
  document.body.dataset.cellLinkTarget = link.target || "";
  document.body.dataset.cellLinkHref = link.href || "";
  cellLinkAudit.classList.remove("link-trusted", "link-custom", "link-blocked");
  if (statusValue === "none") {
    cellLinkAudit.hidden = true;
    cellLinkProtocol.textContent = "Link";
    cellLinkTarget.textContent = "";
    return;
  }
  cellLinkAudit.hidden = false;
  cellLinkAudit.classList.add(`link-${statusValue}`);
  const protocol = link.protocol ? link.protocol.toUpperCase() : "Link";
  if (statusValue === "blocked") {
    cellLinkProtocol.textContent = `${protocol} blocked`;
  } else if (statusValue === "custom") {
    cellLinkProtocol.textContent = `${protocol} custom link`;
  } else {
    cellLinkProtocol.textContent = `${protocol} link`;
  }
  cellLinkTarget.textContent = link.target || link.href || "Link";
}

function selectedCellKey() {
  return documentId ? `${documentId}:${selected.row}:${selected.col}:${aggregateRowAt(selected.row) ? "aggregate" : "data"}` : "";
}

function normalizeURL(value) {
  return analyzeCellLink(value).href;
}

function analyzeCellLink(value) {
  const text = String(value ?? "").trim();
  if (!text) return emptyCellLink();
  const bareDomain = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+(?:[/?#][^\s]*)?$/i;
  const hasProtocol = /^[a-z][a-z0-9+.-]*:/i.test(text);
  if (/\s/.test(text)) {
    return hasProtocol ? blockedCellLink(text, protocolNameFromText(text), "Contains whitespace") : emptyCellLink();
  }
  const candidate = bareDomain.test(text) ? `https://${text}` : text;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(candidate)) return emptyCellLink();
  const preflightReason = unsafeLinkPreflightReason(candidate);
  if (preflightReason) {
    return blockedCellLink(text, protocolNameFromText(candidate), preflightReason);
  }
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return blockedCellLink(text, protocolNameFromText(candidate), "Invalid link");
  }
  const protocol = parsed.protocol.toLowerCase();
  const protocolName = protocol.replace(/:$/, "");
  const parsedReason = unsafeParsedLinkReason(parsed);
  if (parsedReason) {
    return blockedCellLink(text, protocolName, parsedReason);
  }
  if (blockedLinkProtocols.has(protocol)) {
    return blockedCellLink(text, protocolName, "Unsafe protocol");
  }
  if ((protocol === "http:" || protocol === "https:") && !parsed.hostname) {
    return blockedCellLink(text, protocolName, "Missing host");
  }
  if (protocol === "mailto:" && !validMailtoLink(candidate)) {
    return blockedCellLink(text, protocolName, "Invalid email link");
  }
  if (protocol === "file:" && !parsed.hostname && !parsed.pathname) {
    return blockedCellLink(text, protocolName, "Missing file path");
  }
  if (!trustedLinkProtocols.has(protocol) && !customLinkProtocols.includes(protocolName)) {
    return blockedCellLink(text, protocolName, "Protocol not allowed");
  }
  return {
    href: candidate,
    protocol: protocolName,
    status: trustedLinkProtocols.has(protocol) ? "trusted" : "custom",
    target: linkTargetLabel(parsed, candidate),
  };
}

function unsafeLinkPreflightReason(candidate) {
  if (/[\u0000-\u001f\u007f]/.test(candidate)) return "Contains control characters";
  if (/%(?:0[0-9a-f]|1[0-9a-f]|7f)/i.test(candidate)) return "Contains encoded control characters";
  if (candidate.includes("\\")) return "Contains unsafe path separators";
  return "";
}

function unsafeParsedLinkReason(parsed) {
  const protocol = parsed.protocol.toLowerCase();
  if ((protocol === "http:" || protocol === "https:") && (parsed.username || parsed.password)) {
    return "Contains embedded credentials";
  }
  return "";
}

function emptyCellLink() {
  return { href: "", protocol: "", status: "none", target: "" };
}

function blockedCellLink(text, protocol, reason) {
  return {
    href: "",
    protocol: protocol || "",
    status: "blocked",
    target: protocol ? `${reason}: ${protocol}` : reason || text,
  };
}

function protocolNameFromText(text) {
  const match = String(text ?? "").match(/^([a-z][a-z0-9+.-]*):/i);
  return match ? match[1].toLowerCase() : "";
}

function validMailtoLink(value) {
  const address = value.replace(/^mailto:/i, "").split(/[?#]/, 1)[0];
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/i.test(address);
}

function linkTargetLabel(parsed, fallback) {
  if (parsed.protocol === "mailto:") {
    return safeDecodeURIComponent(parsed.pathname).replace(/^\/+/, "") || fallback;
  }
  if (parsed.protocol === "file:") {
    const prefix = parsed.hostname ? `//${parsed.hostname}` : "";
    return safeDecodeURIComponent(`${prefix}${parsed.pathname}`) || fallback;
  }
  const target = `${parsed.host || ""}${parsed.pathname || ""}${parsed.search || ""}${parsed.hash || ""}`;
  return safeDecodeURIComponent(target || fallback);
}

function safeDecodeURIComponent(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function linkUnavailableMessage(link) {
  if (link.status === "blocked") {
    return link.protocol ? `Link blocked: ${link.protocol} protocol` : "Link blocked";
  }
  return "Selected cell is not a link";
}

function openSelectedCellLink() {
  const link = analyzeCellLink(valueAt(selected.row, selected.col));
  openCellLinkWithPrompt(link);
}

function openCellLinkWithPrompt(link) {
  if (!link.href) {
    status.textContent = linkUnavailableMessage(link);
    return;
  }
  if (linkRequiresCustomProtocolPrompt(link)) {
    openCustomLinkConfirmDialog(link);
    return;
  }
  openAuditedCellLink(link);
}

function linkRequiresCustomProtocolPrompt(link) {
  return link.status === "custom" && !confirmedCustomLinkProtocols.includes(link.protocol);
}

function openCustomLinkConfirmDialog(link) {
  if (!linkConfirmDialog) {
    openAuditedCellLink(link);
    return;
  }
  pendingLinkConfirmation = { ...link };
  linkConfirmDialog.hidden = false;
  if (linkConfirmProtocol) {
    linkConfirmProtocol.textContent = tf("link.prompt.protocol", { protocol: link.protocol.toUpperCase() });
  }
  if (linkConfirmTarget) {
    linkConfirmTarget.textContent = tf("link.prompt.target", { target: link.target || link.href });
  }
  if (linkConfirmRemember) {
    linkConfirmRemember.checked = false;
  }
  document.body.dataset.linkConfirmDialog = "open";
  document.body.dataset.linkConfirmProtocol = link.protocol;
  document.body.dataset.linkConfirmHref = link.href;
  document.body.dataset.linkConfirmTarget = link.target || link.href;
  document.body.dataset.linkConfirmRemembered = "false";
  status.textContent = tf("link.status.confirm", { protocol: link.protocol });
  confirmOpenLinkButton?.focus();
}

function closeCustomLinkConfirmDialog() {
  pendingLinkConfirmation = null;
  if (linkConfirmDialog) linkConfirmDialog.hidden = true;
  document.body.dataset.linkConfirmDialog = "closed";
  document.body.dataset.linkConfirmProtocol = "";
  document.body.dataset.linkConfirmHref = "";
  document.body.dataset.linkConfirmTarget = "";
}

function cancelCustomLinkConfirmDialog() {
  closeCustomLinkConfirmDialog();
  status.textContent = t("link.status.canceled");
}

function confirmCustomLinkOpen() {
  const link = pendingLinkConfirmation;
  if (!link?.href) {
    closeCustomLinkConfirmDialog();
    return;
  }
  const remember = Boolean(linkConfirmRemember?.checked);
  if (remember) {
    rememberCustomLinkProtocol(link.protocol);
  }
  closeCustomLinkConfirmDialog();
  document.body.dataset.linkConfirmRemembered = remember ? "true" : "false";
  openAuditedCellLink(link, { remembered: remember });
}

function openAuditedCellLink(link, options = {}) {
  window.__opencsvLastOpenedLink = link.href;
  document.body.dataset.lastOpenedLink = link.href;
  document.body.dataset.lastOpenedLinkProtocol = link.protocol || "";
  window.open(link.href, "_blank", "noopener");
  status.textContent = options.remembered
    ? tf("link.status.remembered", { href: link.href, protocol: link.protocol })
    : tf("link.status.opened", { href: link.href });
}

function cellAtPoint(x, y) {
  if (x < rowNumberWidth || y < headerHeight) return null;
  const row = rowAt(y);
  const col = columnAt(x);
  if (row < 0 || col < 0) return null;
  return { row, col };
}

function urlAtPoint(x, y) {
  return cellLinkAtPoint(x, y).href;
}

function cellLinkAtPoint(x, y) {
  const cell = cellAtPoint(x, y);
  if (!cell) return emptyCellLink();
  return analyzeCellLink(valueAt(cell.row, cell.col));
}

function clearURLHover() {
  if (!hoverURL) return;
  hoverURL = "";
  document.body.dataset.hoverUrl = "";
  syncCanvasHoverChrome();
}

function clearResizeHover() {
  if (hoverResizeColumn < 0) return;
  hoverResizeColumn = -1;
  document.body.dataset.resizeColumn = "";
  syncCanvasHoverChrome();
}

function clearFillHandleHover() {
  if (draggingFillHandle || !hoverFillHandle) return;
  hoverFillHandle = false;
  document.body.dataset.fillHandle = "";
  syncCanvasHoverChrome();
}

function syncCanvasHoverChrome() {
  if (pendingRowReorder?.active) {
    canvas.style.cursor = "grabbing";
    canvas.title = localizedGridCanvas("moveRow");
    return;
  }
  if (pendingColumnReorder?.active) {
    canvas.style.cursor = "grabbing";
    canvas.title = localizedGridCanvas("moveColumn");
    return;
  }
  if (draggingFillHandle || hoverFillHandle) {
    canvas.style.cursor = "crosshair";
    canvas.title = localizedGridCanvas("fillSelection");
    return;
  }
  const resizeColumn = resizingColumn >= 0 ? resizingColumn : hoverResizeColumn;
  if (resizeColumn >= 0 && columns[resizeColumn]) {
    canvas.style.cursor = "col-resize";
    canvas.title = localizedGridCanvas("resizeColumn", { column: localizedGridColumnLabel(columns[resizeColumn], resizeColumn) });
    return;
  }
  if (hoverURL) {
    canvas.style.cursor = "pointer";
    canvas.title = hoverURL;
    return;
  }
  if (pendingColumnReorder) {
    canvas.style.cursor = "grab";
    canvas.title = localizedGridCanvas("dragMoveColumn");
    return;
  }
  if (pendingRowReorder) {
    canvas.style.cursor = "grab";
    canvas.title = localizedGridCanvas("dragMoveRow");
    return;
  }
  canvas.style.cursor = "";
  canvas.removeAttribute("title");
}

function updateURLHover(event) {
  if (draggingFillHandle || draggingSelection || resizingColumn >= 0 || editing || !documentId) {
    clearURLHover();
    return;
  }
  if (!(event.metaKey || event.ctrlKey)) {
    clearURLHover();
    return;
  }
  const rect = canvas.getBoundingClientRect();
  const url = urlAtPoint(event.clientX - rect.left, event.clientY - rect.top);
  if (!url) {
    clearURLHover();
    return;
  }
  hoverURL = url;
  document.body.dataset.hoverUrl = url;
  syncCanvasHoverChrome();
}

function updateCanvasHover(event) {
  if (draggingFillHandle || draggingSelection || resizingColumn >= 0 || pendingColumnReorder?.active || pendingRowReorder?.active || editing || !documentId) {
    clearURLHover();
    clearResizeHover();
    clearFillHandleHover();
    return;
  }
  if (event.metaKey || event.ctrlKey) {
    clearResizeHover();
    clearFillHandleHover();
    updateURLHover(event);
    return;
  }
  clearURLHover();
  const rect = canvas.getBoundingClientRect();
  const x = event.clientX - rect.left;
  const y = event.clientY - rect.top;
  if (fillHandleAt(x, y)) {
    clearResizeHover();
    hoverFillHandle = true;
    document.body.dataset.fillHandle = selectionSummary();
    syncCanvasHoverChrome();
    return;
  }
  clearFillHandleHover();
  const col = headerResizeColumnAt(x, y);
  if (col < 0) {
    if (pendingColumnReorder && !pendingColumnReorder.active) {
      pendingColumnReorder = null;
      syncCanvasHoverChrome();
    }
    clearResizeHover();
    return;
  }
  hoverResizeColumn = col;
  document.body.dataset.resizeColumn = String(col);
  if (pendingColumnReorder && !pendingColumnReorder.active) {
    pendingColumnReorder = null;
  }
  syncCanvasHoverChrome();
}

function openGridContextMenu(event) {
  if (!documentId || columns.length === 0 || totalRows === 0) return;
  const rect = canvas.getBoundingClientRect();
  const x = event.clientX - rect.left;
  const y = event.clientY - rect.top;
  const target = gridContextTargetAt(x, y);
  event.preventDefault();
  if (!target) {
    closeGridContextMenu();
    return;
  }
  if (editing) commitEditor();
  closeColumnMenu();
  selectGridContextTarget(target);
  renderGridContextMenu(target, event.clientX, event.clientY);
  draw();
}

function gridContextTargetAt(x, y) {
  if (y < 0 || x < 0 || x > canvas.clientWidth || y > canvas.clientHeight) return null;
  if (y < headerHeight && x >= rowNumberWidth) {
    const col = columnAt(x);
    return col >= 0 ? { kind: "column", col } : null;
  }
  if (x < rowNumberWidth && y >= headerHeight) {
    const row = rowAt(y);
    return row >= 0 ? { kind: "row", row } : null;
  }
  const cell = cellAtPoint(x, y);
  return cell ? { kind: "cell", ...cell } : null;
}

function selectGridContextTarget(target) {
  if (target.kind === "column") {
    selectColumnRange(target.col);
    return;
  }
  if (target.kind === "row") {
    selectRowRange(target.row);
    return;
  }
  if (selectionCellCount() > 1 && activeSelectionRanges().some((range) => rangeContainsCell(range, target.row, target.col))) {
    return;
  }
  selected = { row: target.row, col: target.col };
  selectionAnchor = { ...selected };
}

function renderGridContextMenu(target, clientX, clientY) {
  const heading = document.createElement("strong");
  heading.textContent = gridContextHeading(target);
  gridContextMenu.replaceChildren(heading);
  const contextCommandIDs = [];

  const addSeparator = () => gridContextMenu.append(document.createElement("hr"));
  const addItem = (label, action, options = {}) => {
    const button = document.createElement("button");
    button.type = "button";
    button.setAttribute("role", "menuitem");
    button.textContent = label;
    if (options.commandID) button.dataset.command = options.commandID;
    button.disabled = Boolean(options.disabled);
    button.addEventListener("click", async () => {
      closeGridContextMenu();
      await action();
    });
    gridContextMenu.append(button);
    return button;
  };
  const addCommand = (commandID, label = "") => {
    const command = commandsById.get(commandID);
    contextCommandIDs.push(commandID);
    const fallbackLabel = label || commandTitle(command || { id: commandID });
    const localizedLabel = command && label === command.title
      ? localizedCommandTitle(command)
      : (translationOrEmpty(`context.${commandID}`) || (label ? fallbackLabel : commandTitle(command || { id: commandID })));
    addItem(localizedLabel, () => executeCommand(commandID), {
      commandID,
      disabled: !command || isCommandDisabled(command),
    });
  };

  addCommand("edit.copy", "Copy");
  addCommand("edit.copyWithHeaders", "Copy with Headers");
  addCommand("edit.copyCsv", "Copy as CSV");
  addCommand("edit.copyMarkdown", "Copy as Markdown");
  addCommand("edit.copyJson", "Copy as JSON");
  addCommand("edit.copyHtml", "Copy as HTML");
  addCommand("edit.copySql", "Copy as SQL");
  addCommand("edit.copyLatex", "Copy as LaTeX");
  addCommand("edit.copyRaw", "Copy Raw");
  if (target.kind !== "column") {
    addCommand("edit.copyRow", "Copy Row");
    addCommand("edit.copyRowWithHeaders", "Copy Row with Headers");
    for (const commandID of copyRowFormatCommands.keys()) addCommand(commandID);
  }
  if (target.kind !== "row") {
    addCommand("edit.copyColumn", "Copy Column");
    addCommand("edit.copyColumnWithHeader", "Copy Column with Header");
    for (const commandID of copyColumnFormatCommands.keys()) addCommand(commandID);
  }

  const url = target.kind === "cell" ? normalizeURL(valueAt(selected.row, selected.col)) : "";
  if (url) {
    addCommand("cell.openLink", "Open Link");
  }

  if (target.kind === "cell") {
    addSeparator();
    addCommand("format.toggleCellQuote", "Toggle Cell Quote");
    addCommand("format.quoteSelection", "Quote Selection");
    addCommand("format.noQuoteSelection", "No Quote Selection");
    addCommand("format.clearSelectionQuote", "Clear Selection Quote");
    addSeparator();
    addCommand("text.trim", "Trim");
    addCommand("text.uppercase", "Uppercase");
    addCommand("text.lowercase", "Lowercase");
    addCommand("text.snakeCase", "Snake Case");
    addCommand("text.kebabCase", "Kebab Case");
    addCommand("text.camelCase", "Camel Case");
    addCommand("text.pascalCase", "Pascal Case");
    addCommand("text.titleCase", "Title Case");
    addCommand("text.fullWidth", "Full Width");
    addCommand("text.halfWidth", "Half Width");
    addCommand("text.normalizeNFC", "Normalize NFC");
    addCommand("text.normalizeNFD", "Normalize NFD");
    addCommand("text.normalizeNFKC", "Normalize NFKC");
    addCommand("text.normalizeNFKD", "Normalize NFKD");
    addSeparator();
    addCommand("cell.fillDown", "Fill Down");
    addCommand("cell.fillRight", "Fill Right");
    addCommand("cell.fillUp", "Fill Up");
    addCommand("cell.fillLeft", "Fill Left");
    addCommand("cell.swapUp", "Swap Up");
    addCommand("cell.swapDown", "Swap Down");
    addCommand("cell.swapLeft", "Swap Left");
    addCommand("cell.swapRight", "Swap Right");
    addCommand("cell.joinHorizontal", "Join Cells");
    addCommand("cell.splitHorizontal", "Split Cell");
    addCommand("cell.joinVertical", "Join Cells Vertically");
    addCommand("cell.splitVertical", "Split Cell Vertically");
    addSeparator();
    addCommand("selection.insertAggregateRow", "Add Aggregate Row");
    addCommand("selection.insertSumRow", "Add Sum Row");
    addCommand("selection.insertAverageRow", "Add Average Row");
    addCommand("selection.insertMinRow", "Add Min Row");
    addCommand("selection.insertMaxRow", "Add Max Row");
    addCommand("selection.insertCountRow", "Add Count Row");
    addSeparator();
    addCommand("table.transpose", "Transpose");
    addCommand("table.dedupeRows", "Remove Duplicate Rows");
    addCommand("table.dedupeColumns", "Remove Duplicate Columns");
    addCommand("column.filterBySelectedValue", "Filter by Cell");
    addCommand("column.sortAscending", "Sort Column Ascending");
    addCommand("column.sortDescending", "Sort Column Descending");
  } else if (target.kind === "column") {
    addSeparator();
    addCommand("format.toggleColumnQuote", "Toggle Column Quote");
    addSeparator();
    for (const spec of columnTextTransformSpecs) {
      addCommand(spec.id, spec.label);
    }
    addSeparator();
    addCommand("column.sortAscending", "Sort Ascending");
    addCommand("column.sortDescending", "Sort Descending");
    addCommand("column.sortLengthAscending", "Sort Length Ascending");
    addCommand("column.sortLengthDescending", "Sort Length Descending");
    addCommand("column.addSortAscending", "Then Sort Ascending");
    addCommand("column.addSortDescending", "Then Sort Descending");
    addCommand("column.filterBySelectedValue", "Filter by Selected Value");
    addCommand("column.filterBlanks", "Show Blanks");
    addCommand("column.filterNonBlanks", "Show Non-Blanks");
    addCommand("view.filterBuilder", "Filter Builder");
  }

  if (target.kind !== "column") {
    addSeparator();
    addCommand("row.insert");
    addCommand("row.delete");
    addCommand("row.cut");
    addCommand("row.paste");
    addCommand("row.pasteBelow");
    addCommand("row.hide");
    addCommand("row.showAll");
  }
  if (target.kind !== "row") {
    addSeparator();
    addCommand("column.insert");
    addCommand("column.delete");
    addCommand("column.cut");
    addCommand("column.paste");
    addCommand("column.pasteRight");
    addCommand("column.hide");
    addCommand("column.showAll");
  }
  addSeparator();
  addCommand("view.clear");

  gridContextMenu.hidden = false;
  const menuRect = gridContextMenu.getBoundingClientRect();
  const left = Math.min(Math.max(8, clientX), window.innerWidth - menuRect.width - 8);
  const top = Math.min(Math.max(8, clientY), window.innerHeight - menuRect.height - 8);
  gridContextMenu.style.left = `${left}px`;
  gridContextMenu.style.top = `${top}px`;
  gridContextMenu.dataset.target = target.kind;
  document.body.dataset.gridContextTarget = target.kind;
  document.body.dataset.gridContextCommands = contextCommandIDs.join(",");
}

function gridContextHeading(target) {
  if (target.kind === "column") return `Column: ${columns[target.col]?.name ?? target.col + 1}`;
  if (target.kind === "row") return `Row ${target.row + 1}`;
  const column = columns[target.col]?.name ?? `Column ${target.col + 1}`;
  return `Cell ${target.row + 1}, ${column}`;
}

function closeGridContextMenu() {
  if (gridContextMenu.hidden) return;
  gridContextMenu.hidden = true;
  gridContextMenu.replaceChildren();
  gridContextMenu.dataset.target = "";
  document.body.dataset.gridContextTarget = "";
  document.body.dataset.gridContextCommands = "";
  document.body.dataset.sqlResultContext = "";
  document.body.dataset.sqlResultContextCommands = "";
}

function normalizedSelection() {
  const startRow = Math.max(0, Math.min(selectionAnchor.row, selected.row));
  const endRow = Math.max(0, Math.max(selectionAnchor.row, selected.row));
  const startCol = Math.max(0, Math.min(selectionAnchor.col, selected.col));
  const endCol = Math.max(0, Math.max(selectionAnchor.col, selected.col));
  return {
    startRow,
    endRow: Math.min(totalRows - 1, endRow),
    startCol,
    endCol: Math.min(columns.length - 1, endCol),
  };
}

function normalizedSmartSelectionRanges() {
  if (!smartSelectionRanges.length) return [];
  return smartSelectionRanges
    .map((range) => normalizeRange(range))
    .filter(Boolean);
}

function activeSelectionRanges() {
  const primary = normalizedSelection();
  const smart = normalizedSmartSelectionRanges();
  if (smart.some((range) => rangeContainsRange(range, primary))) return dedupeRanges(smart);
  return dedupeRanges([primary, ...smart].filter(Boolean));
}

function normalizeRange(range) {
  if (!documentId || columns.length === 0 || totalRows === 0 || !range) return null;
  const startRow = Math.max(0, range.startRow);
  const endRow = Math.min(totalRows - 1, range.endRow);
  const startCol = Math.max(0, range.startCol);
  const endCol = Math.min(columns.length - 1, range.endCol);
  if (endRow < startRow || endCol < startCol) return null;
  return { startRow, endRow, startCol, endCol };
}

function rangeKey(range) {
  return `${range.startRow}:${range.startCol}-${range.endRow}:${range.endCol}`;
}

function dedupeRanges(ranges) {
  const seen = new Set();
  const result = [];
  for (const range of ranges) {
    const normalized = normalizeRange(range);
    if (!normalized) continue;
    const key = rangeKey(normalized);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(normalized);
  }
  return result;
}

function rangeCellCount(range) {
  return (range.endRow - range.startRow + 1) * (range.endCol - range.startCol + 1);
}

function selectionCellCount() {
  if (!documentId || columns.length === 0 || totalRows === 0) return 0;
  return activeSelectionRanges().reduce((count, range) => count + rangeCellCount(range), 0);
}

function selectionSummary(range = null) {
  if (!documentId || columns.length === 0 || totalRows === 0) return "";
  const ranges = range ? [range] : activeSelectionRanges();
  const base = ranges.map(rangeKey).join(";");
  return includeHeadersInSelection ? `${base}:headers` : base;
}

function aggregateStatsKey() {
  return [
    documentId || "",
    windowGeneration,
    sourceRowCount,
    columns.length,
    selectionSummary(),
  ].join("|");
}

function currentSelectionAggregateStats() {
  const key = aggregateStatsKey();
  if (aggregateStatsCacheKey === key && aggregateStatsCache) return aggregateStatsCache;
  aggregateStatsCache = selectionAggregateStats();
  aggregateStatsCacheKey = key;
  return aggregateStatsCache;
}

function selectionAggregateStats() {
  const startedAt = Date.now();
  const count = selectionCellCount();
  const stats = {
    count,
    numericCount: 0,
    limited: false,
    scannedCells: 0,
    elapsedMs: 0,
    sum: 0,
    avg: 0,
    min: 0,
    max: 0,
  };
  if (count <= 1) return stats;
  if (count > aggregateScanCellLimit) {
    stats.limited = true;
    stats.elapsedMs = Date.now() - startedAt;
    return stats;
  }
  let minValue = Number.POSITIVE_INFINITY;
  let maxValue = Number.NEGATIVE_INFINITY;
  for (const range of activeSelectionRanges()) {
    if (range.endRow >= sourceRowCount) {
      stats.limited = true;
      stats.elapsedMs = Date.now() - startedAt;
      return stats;
    }
    for (let row = range.startRow; row <= range.endRow; row++) {
      for (let col = range.startCol; col <= range.endCol; col++) {
        stats.scannedCells++;
        const raw = valueAt(row, col).trim();
        if (raw === "") continue;
        const value = Number(raw);
        if (!Number.isFinite(value)) continue;
        stats.numericCount++;
        stats.sum += value;
        minValue = Math.min(minValue, value);
        maxValue = Math.max(maxValue, value);
      }
    }
  }
  if (stats.numericCount) {
    stats.avg = stats.sum / stats.numericCount;
    stats.min = minValue;
    stats.max = maxValue;
  }
  stats.elapsedMs = Date.now() - startedAt;
  return stats;
}

function selectionAggregateSummary(stats = currentSelectionAggregateStats()) {
  if (stats.count <= 1) return "";
  if (stats.limited) {
    const headerNote = includeHeadersInSelection ? t("aggregate.summary.headersIncluded") : "";
    return tf("aggregate.summary.selectedWithHeaders", { count: formatCount(stats.count), headers: headerNote });
  }
  if (!stats.numericCount) {
    return tf("aggregate.summary.selected", { count: formatCount(stats.count) });
  }
  return tf("aggregate.summary.numeric", {
    count: formatCount(stats.count),
    sum: formatNumber(stats.sum),
    avg: formatNumber(stats.avg),
    min: formatNumber(stats.min),
    max: formatNumber(stats.max),
  });
}

function aggregateMetricOptions(stats = currentSelectionAggregateStats()) {
  if (stats.count <= 1) return [];
  if (!stats.numericCount) return ["count"];
  return ["sum", "avg", "min", "max", "count"];
}

function normalizeAggregateMetric(stats = currentSelectionAggregateStats()) {
  const options = aggregateMetricOptions(stats);
  if (!options.length) return "";
  if (!options.includes(activeAggregateMetric)) activeAggregateMetric = options[0];
  return activeAggregateMetric;
}

function activeAggregate(stats = currentSelectionAggregateStats()) {
  const metric = normalizeAggregateMetric(stats);
  if (!metric) return null;
  const value = metric === "count" ? stats.count : stats[metric];
  return {
    metric,
    label: aggregateMetricLabel(metric),
    value,
    formatted: formatNumber(value),
  };
}

function aggregateMetricLabel(metric) {
  return localizedAggregateMetric(metric);
}

function updateAggregateStatus(stats = currentSelectionAggregateStats()) {
  document.body.dataset.aggregateCellCount = String(stats.count);
  document.body.dataset.aggregateNumericCount = String(stats.numericCount);
  document.body.dataset.aggregateLimited = String(Boolean(stats.limited));
  document.body.dataset.aggregateScannedCells = String(stats.scannedCells);
  document.body.dataset.aggregateElapsedMs = String(stats.elapsedMs);
  const aggregate = activeAggregate(stats);
  if (!aggregate) {
    aggregateStatusButton.hidden = true;
    aggregateStatusButton.disabled = true;
    aggregateStatusButton.textContent = t("aggregate.button.empty");
    aggregateStatusButton.removeAttribute("aria-label");
    delete document.body.dataset.aggregateActive;
    return;
  }
  aggregateStatusButton.hidden = false;
  aggregateStatusButton.disabled = false;
  const aggregateLabel = localizedAggregateValue(aggregate);
  aggregateStatusButton.textContent = aggregateLabel;
  aggregateStatusButton.title = t("aggregate.button.title");
  aggregateStatusButton.setAttribute("aria-label", aggregateLabel);
  document.body.dataset.aggregateActive = `${aggregate.metric}:${aggregate.formatted}`;
}

function cycleAggregateMetric() {
  const stats = selectionAggregateStats();
  const options = aggregateMetricOptions(stats);
  if (!options.length) {
    status.textContent = localizedAggregateStatus("selectMultiple");
    return;
  }
  const current = normalizeAggregateMetric(stats);
  const index = Math.max(0, options.indexOf(current));
  activeAggregateMetric = options[(index + 1) % options.length];
  const aggregate = activeAggregate(stats);
  updateAggregateStatus(stats);
  draw();
  status.textContent = localizedAggregateValue(aggregate);
}

async function copyActiveAggregate() {
  const aggregate = activeAggregate();
  if (!aggregate) {
    status.textContent = localizedAggregateStatus("selectMultipleCopy");
    return;
  }
  const text = aggregate.formatted;
  window.__opencsvLastAggregateText = text;
  document.body.dataset.aggregatePreview = `${aggregate.metric}:${text}`;
  try {
    await writeClipboardText(text);
    status.textContent = localizedAggregateStatus("copied", { label: aggregate.label, value: text });
  } catch (error) {
    status.textContent = localizedAggregateStatus("copyFailed", { message: error.message });
  }
}

function insertAggregateRow(metricOverride = "") {
  if (!documentId) return;
  const range = normalizedSelection();
  if (range.endRow >= sourceRowCount) {
    status.textContent = localizedAggregateStatus("selectDataRows");
    return;
  }
  const stats = selectionAggregateStats();
  const options = aggregateMetricOptions(stats);
  let metric = "";
  if (metricOverride) {
    if (!options.includes(metricOverride)) {
      status.textContent = metricOverride === "count" ? localizedAggregateStatus("selectCellsCount") : localizedAggregateStatus("selectNumericCells");
      return;
    }
    metric = metricOverride;
  } else {
    metric = normalizeAggregateMetric(stats);
  }
  if (!metric) {
    status.textContent = metricOverride === "count" ? localizedAggregateStatus("selectCellsCount") : localizedAggregateStatus("selectNumericCells");
    return;
  }
  const row = aggregateRowForSelection(range, metric);
  if (!row) return;
  aggregateRows.push(row);
  syncTotalRows();
  selected = { row: totalRows - 1, col: range.startCol };
  selectionAnchor = { ...selected };
  document.body.dataset.aggregateRowPreview = `${metric}:${row.values.join("|")}`;
  draw();
  status.textContent = localizedAggregateStatus("addedRow", { label: aggregateMetricLabel(metric) });
}

function aggregateRowForSelection(range, metric) {
  const values = Array.from({ length: allColumns.length }, () => "");
  const labelCol = aggregateLabelColumn(range);
  if (labelCol >= 0) values[sourceColFor(labelCol)] = aggregateMetricLabel(metric);
  let populated = 0;
  for (let col = range.startCol; col <= range.endCol; col++) {
    const value = aggregateValueForColumn(range, col, metric);
    if (value === "") continue;
    values[sourceColFor(col)] = value;
    populated++;
  }
  if (populated === 0) {
    status.textContent = localizedAggregateStatus("noNumeric");
    return null;
  }
  return {
    metric,
    label: aggregateMetricLabel(metric),
    values,
  };
}

function aggregateLabelColumn(range) {
  if (range.startCol > 0) return 0;
  if (range.endCol + 1 < columns.length) return range.endCol + 1;
  return -1;
}

function aggregateValueForColumn(range, col, metric) {
  if (metric === "count") return String(range.endRow - range.startRow + 1);
  const values = [];
  for (let row = range.startRow; row <= range.endRow; row++) {
    const raw = valueAt(row, col).trim();
    if (raw === "") continue;
    const value = Number(raw);
    if (Number.isFinite(value)) values.push(value);
  }
  if (!values.length) return "";
  if (metric === "sum") return formatNumber(values.reduce((sum, value) => sum + value, 0));
  if (metric === "avg") return formatNumber(values.reduce((sum, value) => sum + value, 0) / values.length);
  if (metric === "min") return formatNumber(Math.min(...values));
  if (metric === "max") return formatNumber(Math.max(...values));
  return "";
}

function removeSelectedAggregateRow() {
  const index = aggregateRowIndex(selected.row);
  if (index < 0) return false;
  aggregateRows.splice(index, 1);
  syncTotalRows();
  selected = {
    row: Math.max(0, Math.min(totalRows - 1, selected.row - 1)),
    col: selected.col,
  };
  selectionAnchor = { ...selected };
  document.body.dataset.aggregateRowPreview = `removed:${aggregateRows.length}`;
  draw();
  status.textContent = localizedAggregateStatus("removedRow");
  return true;
}

function openCommandPalette() {
  paletteOpen = true;
  paletteIndex = 0;
  paletteInput.value = "";
  commandPalette.hidden = false;
  renderCommandPalette();
  paletteInput.focus();
}

function closeCommandPalette() {
  paletteOpen = false;
  commandPalette.hidden = true;
  paletteList.replaceChildren();
  canvas.focus();
}

function openKeyboardShortcuts() {
  shortcutEditorOpen = true;
  recordingShortcutID = "";
  pendingShortcutConflict = null;
  shortcutsSearch.value = "";
  shortcutImportPanel.hidden = true;
  shortcutImportText.value = "";
  syncShortcutImportControls();
  shortcutsPanel.hidden = false;
  renderMacroManager();
  renderKeyboardShortcuts();
  shortcutsSearch.focus();
}

function closeKeyboardShortcuts() {
  shortcutEditorOpen = false;
  recordingShortcutID = "";
  pendingShortcutConflict = null;
  shortcutsPanel.hidden = true;
  shortcutImportPanel.hidden = true;
  shortcutImportText.value = "";
  document.body.dataset.shortcutImportPanel = "closed";
  shortcutsList.replaceChildren();
  canvas.focus();
}

function renderKeyboardShortcuts() {
  syncResetAllShortcutsButton();
  const query = shortcutsSearch.value.trim().toLowerCase();
  const commands = Array.from(commandsById.values())
    .filter((command) => command.implemented !== false)
    .filter((command) => !query || commandFuzzyScore(command, query) > 0 || effectiveShortcut(command).toLowerCase().includes(query))
    .sort((left, right) => commandTitle(left).localeCompare(commandTitle(right)));
  if (!commands.length) {
    shortcutsList.replaceChildren(emptyPaletteNode(t("shortcut.noMatches")));
    return;
  }

  const fragment = document.createDocumentFragment();
  for (const command of commands) {
    const row = document.createElement("div");
    row.className = command.id === recordingShortcutID ? "shortcut-row recording" : "shortcut-row";
    row.setAttribute("role", "listitem");

    const meta = document.createElement("div");
    const title = document.createElement("strong");
    title.textContent = localizedCommandTitle(command);
    const description = document.createElement("span");
    description.textContent = localizedCommandDescription(command);
    meta.append(title, description);

    const binding = effectiveShortcutBinding(command);
    const shortcut = document.createElement("kbd");
    shortcut.textContent = command.id === recordingShortcutID
      ? t("shortcut.pressShortcut")
      : binding.shortcut;
    if (binding.when) shortcut.title = tf("shortcut.contextWhen", { context: shortcutContextLabel(binding.when) });

    const contextSelect = document.createElement("select");
    contextSelect.className = "shortcut-context";
    contextSelect.setAttribute("aria-label", tf("shortcut.contextAria", { command: localizedCommandTitle(command) }));
    for (const optionValue of shortcutContextOptions) {
      const option = document.createElement("option");
      option.value = optionValue.id;
      option.textContent = shortcutContextOptionLabel(optionValue);
      contextSelect.append(option);
    }
    if (binding.when && !shortcutContextOptions.some((option) => option.id === binding.when)) {
      const option = document.createElement("option");
      option.value = binding.when;
      option.textContent = shortcutContextLabel(binding.when);
      contextSelect.append(option);
    }
    contextSelect.value = binding.when;
    contextSelect.addEventListener("change", () => updateShortcutContext(command, contextSelect.value));

    const actions = document.createElement("div");
    actions.className = "shortcut-actions";
    const recordButton = document.createElement("button");
    recordButton.type = "button";
    recordButton.textContent = command.id === recordingShortcutID ? t("shortcut.cancelRecord") : t("shortcut.record");
    recordButton.addEventListener("click", () => {
      recordingShortcutID = command.id === recordingShortcutID ? "" : command.id;
      pendingShortcutConflict = null;
      renderKeyboardShortcuts();
    });
    const resetButton = document.createElement("button");
    resetButton.type = "button";
    resetButton.textContent = t("shortcut.reset");
    resetButton.disabled = !customShortcuts.has(command.id);
    resetButton.addEventListener("click", () => resetCustomShortcut(command.id));
    actions.append(recordButton, resetButton);
    if (pendingShortcutConflict?.commandID === command.id) {
      const conflictCommand = commandsById.get(pendingShortcutConflict.conflictID);
      const conflictNote = document.createElement("span");
      conflictNote.className = "shortcut-conflict";
      conflictNote.textContent = conflictCommand
        ? tf("shortcut.conflictAssigned", { shortcut: pendingShortcutConflict.shortcut, command: localizedCommandTitle(conflictCommand) })
        : tf("shortcut.conflictAssignedGeneric", { shortcut: pendingShortcutConflict.shortcut });
      const replaceButton = document.createElement("button");
      replaceButton.type = "button";
      replaceButton.textContent = t("shortcut.replace");
      replaceButton.addEventListener("click", replaceShortcutConflict);
      meta.append(conflictNote);
      actions.append(replaceButton);
    }

    row.append(meta, shortcut, contextSelect, actions);
    fragment.append(row);
  }
  shortcutsList.replaceChildren(fragment);
}

function shortcutPresetLabel(preset) {
  return preset?.key ? t(preset.key) : preset?.name || "";
}

function shortcutContextOptionLabel(option) {
  return option?.key ? t(option.key) : option?.label || "";
}

function effectiveShortcut(command) {
  return effectiveShortcutBinding(command).shortcut;
}

function effectiveShortcutBinding(command) {
  if (customShortcuts.has(command.id)) {
    return customShortcuts.get(command.id);
  }
  return { shortcut: command.shortcut || "", when: defaultShortcutWhen(command) };
}

function defaultShortcutWhen(command) {
  if (!command?.scope || command.scope === "global") return "";
  if (command.scope === "grid") return "grid";
  if (command.scope === "view") return "document";
  return "document";
}

function defaultShortcutActive(commandID) {
  return !customShortcuts.has(commandID);
}

function loadCustomShortcuts() {
  try {
    const parsed = JSON.parse(localStorage.getItem(customShortcutsStorageKey) || "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return new Map();
    const bindings = new Map();
    for (const [id, value] of Object.entries(parsed)) {
      const binding = normalizeShortcutBinding(value);
      if (typeof id === "string" && binding) bindings.set(id, binding);
    }
    return bindings;
  } catch {
    return new Map();
  }
}

function saveCustomShortcuts() {
  const value = serializedShortcutMap(customShortcuts);
  localStorage.setItem(customShortcutsStorageKey, JSON.stringify(value));
  document.body.dataset.shortcutCount = String(customShortcuts.size);
  document.body.dataset.shortcutPreview = JSON.stringify(value);
  syncResetAllShortcutsButton();
  applyCommandMetadata();
  renderCommandPalette();
  if (shortcutEditorOpen) renderKeyboardShortcuts();
}

function syncResetAllShortcutsButton() {
  resetAllShortcutsButton.disabled = customShortcuts.size === 0;
  resetAllShortcutsButton.title = customShortcuts.size === 0
    ? t("shortcut.status.defaults")
    : tf("shortcut.status.resetTitle", { count: formatCount(customShortcuts.size) });
}

function applyShortcutPreset() {
  const preset = shortcutPresets.find((item) => item.id === shortcutPresetSelect.value) ?? shortcutPresets[0];
  const result = shortcutMapFromEntries(Object.entries(preset.shortcuts));
  customShortcuts = result.shortcuts;
  pendingShortcutConflict = null;
  saveCustomShortcuts();
  document.body.dataset.shortcutPreset = `${preset.id}:${result.applied}:${result.skipped}`;
  status.textContent = result.skipped
    ? tf("shortcut.status.appliedPresetSkipped", { preset: shortcutPresetLabel(preset), count: formatCount(result.applied), skipped: formatCount(result.skipped) })
    : tf("shortcut.status.appliedPreset", { preset: shortcutPresetLabel(preset), count: formatCount(result.applied) });
}

function shortcutMapFromEntries(entries) {
  const next = new Map();
  let applied = 0;
  let skipped = 0;
  for (const [commandID, rawBinding] of entries) {
    const command = commandsById.get(commandID);
    const binding = normalizeShortcutBinding(rawBinding);
    if (!binding || !command || command.implemented === false || !shortcutAllowed(binding.shortcut)) {
      skipped++;
      continue;
    }
    const conflict = commandForShortcutWithMap(binding.shortcut, binding.when, commandID, next);
    if (conflict) {
      skipped++;
      continue;
    }
    if (binding.shortcut !== command.shortcut || binding.when !== defaultShortcutWhen(command)) {
      next.set(commandID, binding);
    }
    applied++;
  }
  return { shortcuts: next, applied, skipped };
}

function exportShortcuts() {
  const shortcuts = serializedShortcutMap(customShortcuts);
  const payload = {
    kind: shortcutExportKind,
    version: 1,
    exportedAt: new Date().toISOString(),
    shortcuts,
  };
  const text = `${JSON.stringify(payload, null, 2)}\n`;
  window.__opencsvLastShortcutExportText = text;
  document.body.dataset.shortcutExport = String(Object.keys(shortcuts).length);
  document.body.dataset.shortcutExportPreview = text.slice(0, 500);
  triggerDownload(text, "opencsv-shortcuts.json", "application/json;charset=utf-8");
  status.textContent = tf("shortcut.status.exported", { count: formatCount(Object.keys(shortcuts).length) });
}

function showShortcutImportPanel() {
  openKeyboardShortcuts();
  recordingShortcutID = "";
  shortcutImportPanel.hidden = false;
  shortcutImportText.value = "";
  document.body.dataset.shortcutImportPanel = "open";
  syncShortcutImportControls();
  shortcutImportText.focus();
}

function cancelShortcutImport() {
  shortcutImportPanel.hidden = true;
  shortcutImportText.value = "";
  document.body.dataset.shortcutImportPanel = "closed";
  syncShortcutImportControls();
  shortcutsSearch.focus();
}

function syncShortcutImportControls() {
  if (!shortcutImportText) return;
  applyShortcutImportButton.disabled = shortcutImportText.value.trim() === "";
}

function applyShortcutImport() {
  try {
    const imported = parseShortcutImport(shortcutImportText.value);
    const result = mergeImportedShortcuts(imported);
    pendingShortcutConflict = null;
    saveCustomShortcuts();
    shortcutImportPanel.hidden = true;
    shortcutImportText.value = "";
    document.body.dataset.shortcutImport = `${result.imported}:${result.skipped}`;
    document.body.dataset.shortcutImportPanel = "closed";
    status.textContent = result.skipped
      ? tf("shortcut.status.importedSkipped", { count: formatCount(result.imported), skipped: formatCount(result.skipped) })
      : tf("shortcut.status.imported", { count: formatCount(result.imported) });
  } catch (error) {
    status.textContent = tf("shortcut.status.importFailed", { message: error.message });
    document.body.dataset.shortcutImport = "error";
  }
  syncShortcutImportControls();
}

function parseShortcutImport(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(t("shortcut.error.invalidJson"));
  }
  const source = parsed?.shortcuts && typeof parsed.shortcuts === "object" && !Array.isArray(parsed.shortcuts)
    ? parsed.shortcuts
    : parsed;
  if (!source || typeof source !== "object" || Array.isArray(source)) {
    throw new Error(t("shortcut.error.missingObject"));
  }
  return Object.entries(source)
    .filter(([commandID, value]) => typeof commandID === "string" && normalizeShortcutBinding(value))
    .map(([commandID, value]) => [commandID, normalizeShortcutBinding(value)]);
}

function normalizeShortcutText(shortcut) {
  return shortcut
    .split("+")
    .map((part) => part.trim())
    .filter(Boolean)
    .join("+");
}

function normalizeShortcutBinding(value) {
  if (typeof value === "string") {
    return { shortcut: normalizeShortcutText(value), when: "" };
  }
  if (!value || typeof value !== "object" || Array.isArray(value) || typeof value.shortcut !== "string") {
    return null;
  }
  return {
    shortcut: normalizeShortcutText(value.shortcut),
    when: normalizeShortcutWhen(value.when),
  };
}

function normalizeShortcutWhen(value) {
  const when = String(value || "").trim().toLowerCase();
  if (!when) return "";
  if (shortcutContextOptions.some((option) => option.id === when)) return when;
  const parsed = parseShortcutWhenExpression(when);
  return parsed ? serializeShortcutWhenExpression(parsed) : "";
}

function shortcutContextLabel(when) {
  const normalized = normalizeShortcutWhen(when);
  const option = shortcutContextOptions.find((item) => item.id === normalized);
  return option ? shortcutContextOptionLabel(option) : (normalized ? tf("shortcut.context.expression", { expression: normalized }) : t("shortcut.always"));
}

function serializedShortcutMap(map) {
  return Object.fromEntries(
    Array.from(map.entries()).map(([commandID, binding]) => [commandID, serializedShortcutBinding(binding)]),
  );
}

function serializedShortcutBinding(binding) {
  if (!binding?.when) return binding?.shortcut ?? "";
  return { shortcut: binding.shortcut, when: binding.when };
}

function updateShortcutContext(command, whenValue) {
  const when = normalizeShortcutWhen(whenValue);
  const binding = effectiveShortcutBinding(command);
  const next = { shortcut: binding.shortcut, when };
  if (!next.shortcut) {
    customShortcuts.delete(command.id);
    saveCustomShortcuts();
    status.textContent = tf("shortcut.status.resetContext", { command: localizedCommandTitle(command) });
    return;
  }
  const conflict = commandForShortcutWithMap(next.shortcut, next.when, command.id, customShortcuts);
  if (conflict) {
    status.textContent = tf("shortcut.status.overlap", {
      shortcut: next.shortcut,
      command: localizedCommandTitle(conflict),
      context: shortcutContextLabel(next.when),
    });
    renderKeyboardShortcuts();
    return;
  }
  if (next.shortcut === command.shortcut && next.when === defaultShortcutWhen(command)) {
    customShortcuts.delete(command.id);
  } else {
    customShortcuts.set(command.id, next);
  }
  document.body.dataset.shortcutContext = `${command.id}:${next.when || "always"}`;
  saveCustomShortcuts();
  status.textContent = tf("shortcut.status.context", { command: localizedCommandTitle(command), context: shortcutContextLabel(next.when) });
}

function mergeImportedShortcuts(imported) {
  let importedCount = 0;
  let skipped = 0;
  const next = new Map(customShortcuts);
  for (const [commandID, binding] of imported) {
    const command = commandsById.get(commandID);
    if (binding.shortcut === "") {
      if (!command || command.implemented === false) {
        skipped++;
        continue;
      }
      next.set(commandID, binding);
      importedCount++;
      continue;
    }
    if (!command || command.implemented === false || !shortcutAllowed(binding.shortcut)) {
      skipped++;
      continue;
    }
    const conflict = commandForShortcutWithMap(binding.shortcut, binding.when, commandID, next);
    if (conflict) {
      skipped++;
      continue;
    }
    if (binding.shortcut === command.shortcut && binding.when === defaultShortcutWhen(command)) {
      next.delete(commandID);
    } else {
      next.set(commandID, binding);
    }
    importedCount++;
  }
  customShortcuts = next;
  return { imported: importedCount, skipped };
}

function commandForShortcutWithMap(shortcut, when, exceptID, customMap) {
  for (const command of commandsById.values()) {
    if (command.id === exceptID) continue;
    const effective = customMap.has(command.id)
      ? customMap.get(command.id)
      : { shortcut: command.shortcut || "", when: defaultShortcutWhen(command) };
    if (effective.shortcut === shortcut && shortcutContextsOverlap(when, effective.when)) return command;
  }
  return null;
}

function resetCustomShortcut(commandID) {
  const command = commandsById.get(commandID);
  if (!command) return;
  pendingShortcutConflict = null;
  customShortcuts.delete(commandID);
  saveCustomShortcuts();
  status.textContent = tf("shortcut.status.resetCommand", { command: localizedCommandTitle(command) });
}

function resetAllShortcuts() {
  const resetCount = customShortcuts.size;
  recordingShortcutID = "";
  pendingShortcutConflict = null;
  customShortcuts = new Map();
  document.body.dataset.shortcutResetAll = String(resetCount);
  saveCustomShortcuts();
  status.textContent = resetCount
    ? tf("shortcut.status.resetCount", { count: formatCount(resetCount) })
    : t("shortcut.status.alreadyDefaults");
}

function handleShortcutEditorKeydown(event) {
  if (!shortcutEditorOpen) return false;
  if (!recordingShortcutID) {
    if (event.key === "Escape") {
      event.preventDefault();
      closeKeyboardShortcuts();
      return true;
    }
    return false;
  }

  event.preventDefault();
  if (event.key === "Escape") {
    recordingShortcutID = "";
    renderKeyboardShortcuts();
    return true;
  }
  const shortcut = shortcutFromEvent(event);
  if (!shortcut || !shortcutAllowed(shortcut)) {
    status.textContent = t("shortcut.status.useModifier");
    return true;
  }
  const command = commandsById.get(recordingShortcutID);
  if (!command) return true;
  const when = effectiveShortcutBinding(command).when;
  const conflict = commandForShortcut(shortcut, when, command.id);
  if (conflict) {
    pendingShortcutConflict = { commandID: command.id, conflictID: conflict.id, shortcut, when };
    document.body.dataset.shortcutConflict = `${command.id}:${conflict.id}:${shortcut}:${when || "always"}`;
    renderKeyboardShortcuts();
    status.textContent = tf("shortcut.status.assignedConflict", { shortcut, command: localizedCommandTitle(conflict) });
    return true;
  }
  assignShortcut(command, { shortcut, when }, customShortcuts);
  recordingShortcutID = "";
  pendingShortcutConflict = null;
  saveCustomShortcuts();
  status.textContent = tf("shortcut.status.assigned", { command: localizedCommandTitle(command), shortcut });
  return true;
}

function replaceShortcutConflict() {
  if (!pendingShortcutConflict) return;
  const target = commandsById.get(pendingShortcutConflict.commandID);
  const conflict = commandsById.get(pendingShortcutConflict.conflictID);
  if (!target || !conflict) return;
  clearShortcut(conflict, pendingShortcutConflict.shortcut, customShortcuts);
  assignShortcut(target, {
    shortcut: pendingShortcutConflict.shortcut,
    when: pendingShortcutConflict.when,
  }, customShortcuts);
  const message = tf("shortcut.status.moved", {
    shortcut: pendingShortcutConflict.shortcut,
    from: localizedCommandTitle(conflict),
    to: localizedCommandTitle(target),
  });
  recordingShortcutID = "";
  pendingShortcutConflict = null;
  document.body.dataset.shortcutConflict = "resolved";
  saveCustomShortcuts();
  status.textContent = message;
}

function assignShortcut(command, binding, customMap) {
  if (binding.shortcut === command.shortcut && binding.when === defaultShortcutWhen(command)) {
    customMap.delete(command.id);
  } else {
    customMap.set(command.id, binding);
  }
}

function clearShortcut(command, shortcut, customMap) {
  if ((command.shortcut || "") === shortcut) {
    customMap.set(command.id, { shortcut: "", when: "" });
  } else if (customMap.has(command.id) && customMap.get(command.id).shortcut === shortcut) {
    customMap.delete(command.id);
  }
}

function shortcutAllowed(shortcut) {
  return shortcut.includes("Cmd+") || shortcut.includes("Alt+") || /^F\d+$/.test(shortcut);
}

function shortcutContextsOverlap(left, right) {
  const normalizedLeft = normalizeShortcutWhen(left);
  const normalizedRight = normalizeShortcutWhen(right);
  if (!normalizedLeft || !normalizedRight) return true;
  const leftExpression = parseShortcutWhenExpression(normalizedLeft);
  const rightExpression = parseShortcutWhenExpression(normalizedRight);
  if (!leftExpression || !rightExpression) return true;
  return shortcutContextScenarios().some((scenario) => (
    evaluateShortcutWhenExpression(leftExpression, (atom) => Boolean(scenario[atom])) &&
    evaluateShortcutWhenExpression(rightExpression, (atom) => Boolean(scenario[atom]))
  ));
}

function shortcutContextMatches(when, event) {
  const normalized = normalizeShortcutWhen(when);
  if (!normalized) return true;
  const expression = parseShortcutWhenExpression(normalized);
  if (!expression) return true;
  return evaluateShortcutWhenExpression(expression, (atom) => shortcutContextValue(atom, event));
}

function shortcutContextValue(atom, event) {
  switch (atom) {
    case "document":
      return Boolean(documentId);
    case "grid":
      return viewMode === "grid" && !editing && !conditionBuilderOpen && !isTypingTarget(event.target);
    case "sql":
      return viewMode === "sql";
    case "profile":
      return viewMode === "profile";
    case "settings":
      return viewMode === "settings";
    case "diff":
      return viewMode === "diff";
    case "typing":
      return isTypingTarget(event.target);
    default:
      return false;
  }
}

function shortcutContextScenarios() {
  const scenarios = [];
  for (const hasDocument of [false, true]) {
    for (const view of shortcutViewContexts) {
      for (const typing of [false, true]) {
        scenarios.push({
          document: hasDocument,
          grid: view === "grid" && !typing,
          sql: view === "sql",
          profile: view === "profile",
          settings: view === "settings",
          diff: view === "diff",
          typing,
        });
      }
    }
  }
  return scenarios;
}

function parseShortcutWhenExpression(raw) {
  const tokens = tokenizeShortcutWhenExpression(raw);
  if (!tokens) return null;
  let index = 0;

  const parseOr = () => {
    let node = parseAnd();
    if (!node) return null;
    while (tokens[index] === "||") {
      index += 1;
      const right = parseAnd();
      if (!right) return null;
      node = { type: "or", left: node, right };
    }
    return node;
  };

  const parseAnd = () => {
    let node = parseUnary();
    if (!node) return null;
    while (tokens[index] === "&&") {
      index += 1;
      const right = parseUnary();
      if (!right) return null;
      node = { type: "and", left: node, right };
    }
    return node;
  };

  const parseUnary = () => {
    const token = tokens[index];
    if (token === "!") {
      index += 1;
      const operand = parseUnary();
      return operand ? { type: "not", operand } : null;
    }
    if (token === "(") {
      index += 1;
      const node = parseOr();
      if (!node || tokens[index] !== ")") return null;
      index += 1;
      return node;
    }
    if (shortcutContextAtoms.has(token)) {
      index += 1;
      return { type: "atom", value: token };
    }
    return null;
  };

  const expression = parseOr();
  return expression && index === tokens.length ? expression : null;
}

function tokenizeShortcutWhenExpression(raw) {
  const normalized = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/\band\b/g, "&&")
    .replace(/\bor\b/g, "||")
    .replace(/\bnot\b/g, "!");
  const tokens = [];
  let index = 0;
  while (index < normalized.length) {
    const char = normalized[index];
    if (/\s/.test(char)) {
      index += 1;
      continue;
    }
    if (normalized.startsWith("&&", index) || normalized.startsWith("||", index)) {
      tokens.push(normalized.slice(index, index + 2));
      index += 2;
      continue;
    }
    if (char === "!" || char === "(" || char === ")") {
      tokens.push(char);
      index += 1;
      continue;
    }
    const match = normalized.slice(index).match(/^[a-z]+/);
    if (!match) return null;
    tokens.push(match[0]);
    index += match[0].length;
  }
  return tokens;
}

function serializeShortcutWhenExpression(expression, parentPrecedence = 0) {
  const precedence = shortcutWhenExpressionPrecedence(expression);
  let text = "";
  if (expression.type === "atom") {
    text = expression.value;
  } else if (expression.type === "not") {
    text = `!${serializeShortcutWhenExpression(expression.operand, precedence)}`;
  } else {
    const operator = expression.type === "and" ? "&&" : "||";
    text = `${serializeShortcutWhenExpression(expression.left, precedence)} ${operator} ${serializeShortcutWhenExpression(expression.right, precedence + 1)}`;
  }
  return precedence < parentPrecedence ? `(${text})` : text;
}

function shortcutWhenExpressionPrecedence(expression) {
  if (expression.type === "atom") return 4;
  if (expression.type === "not") return 3;
  if (expression.type === "and") return 2;
  return 1;
}

function evaluateShortcutWhenExpression(expression, atomValue) {
  if (expression.type === "atom") return Boolean(atomValue(expression.value));
  if (expression.type === "not") return !evaluateShortcutWhenExpression(expression.operand, atomValue);
  if (expression.type === "and") {
    return evaluateShortcutWhenExpression(expression.left, atomValue) &&
      evaluateShortcutWhenExpression(expression.right, atomValue);
  }
  return evaluateShortcutWhenExpression(expression.left, atomValue) ||
    evaluateShortcutWhenExpression(expression.right, atomValue);
}

function commandForShortcut(shortcut, when = "", exceptID = "") {
  for (const command of commandsById.values()) {
    if (command.id === exceptID) continue;
    const binding = effectiveShortcutBinding(command);
    if (binding.shortcut === shortcut && shortcutContextsOverlap(when, binding.when)) return command;
  }
  return null;
}

function customCommandForShortcut(shortcut, event) {
  for (const [commandID, binding] of customShortcuts.entries()) {
    if (binding.shortcut === shortcut && shortcutContextMatches(binding.when, event)) return commandsById.get(commandID) ?? null;
  }
  return null;
}

function runCustomShortcut(event) {
  if (paletteOpen || shortcutEditorOpen) return false;
  const shortcut = shortcutFromEvent(event);
  if (!shortcut) return false;
  const command = customCommandForShortcut(shortcut, event);
  if (!command) return false;
  event.preventDefault();
  if (isCommandDisabled(command)) {
    status.textContent = localizedCommandStatus("unavailable", { command: localizedCommandTitle(command) });
    return true;
  }
  executeCommand(command.id);
  return true;
}

function shortcutFromEvent(event) {
  const key = shortcutKeyName(event.key);
  if (!key) return "";
  const parts = [];
  if (event.metaKey || event.ctrlKey) parts.push("Cmd");
  if (event.shiftKey && key !== "Shift") parts.push("Shift");
  if (event.altKey && key !== "Alt") parts.push("Alt");
  if (key !== "Cmd" && key !== "Shift" && key !== "Alt") parts.push(key);
  return parts.join("+");
}

function shortcutKeyName(key) {
  if (key === "Meta" || key === "Control") return "Cmd";
  if (key === "Shift") return "Shift";
  if (key === "Alt" || key === "Option") return "Alt";
  if (key === " ") return "Space";
  if (key === "ArrowUp") return "Up";
  if (key === "ArrowDown") return "Down";
  if (key === "ArrowLeft") return "Left";
  if (key === "ArrowRight") return "Right";
  if (/^F\d{1,2}$/i.test(key)) return key.toUpperCase();
  if (key.length === 1) return key.toUpperCase();
  if (key === "Escape") return "";
  return key;
}

function openConditionBuilder() {
  if (!documentId) return;
  conditionBuilderOpen = true;
  document.body.dataset.conditionBuilderClose = "open";
  renderConditionColumns();
  conditionColumn.value = String(sourceColFor(selected.col));
  if (!conditionColumn.value && conditionColumn.options.length > 0) {
    conditionColumn.selectedIndex = 0;
  }
  conditionOperator.value = conditionOperator.value || "contains";
  conditionTemplateSelect.value = "";
  document.body.dataset.conditionTemplate = "";
  clearConditionPreview();
  updateConditionValueState();
  conditionPanel.hidden = false;
  updateCommandState();
  conditionValue.focus();
  conditionValue.select();
}

function closeConditionBuilder(reason = "button") {
  conditionBuilderOpen = false;
  activeConditionRowIndex = -1;
  document.body.dataset.conditionActiveRow = "";
  conditionPanel.hidden = true;
  document.body.dataset.conditionBuilderClose = String(reason || "button");
  updateCommandState();
  canvas.focus();
}

function renderConditionColumns() {
  const previous = conditionColumn.value;
  populateConditionColumnSelect(conditionColumn, previous);
  renderConditionExtraRows();
}

function populateConditionColumnSelect(select, previous = "") {
  const fragment = document.createDocumentFragment();
  for (const column of columns) {
    const option = document.createElement("option");
    option.value = String(column.sourceCol);
    option.textContent = column.name;
    fragment.append(option);
  }
  select.replaceChildren(fragment);
  if ([...select.options].some((option) => option.value === previous)) {
    select.value = previous;
  }
}

function conditionOperatorOptionsFragment() {
  const fragment = document.createDocumentFragment();
  for (const option of conditionOperator.options) {
    fragment.append(option.cloneNode(true));
  }
  return fragment;
}

function renderConditionExtraRows() {
  conditionExtraRows = normalizeConditionExtraRowsForGroups(conditionExtraRows);
  conditionRows.replaceChildren(...conditionExtraRows.map((row, index) => conditionExtraRowElement(row, index)));
  setActiveConditionRowIndex(activeConditionRowIndex);
  updateConditionValueState();
  markConditionPreviewDirty();
}

function normalizeConditionExtraRowsForGroups(rows) {
  const normalized = rows.map((row) => ({
    ...row,
    groupStart: conditionGroupCount(row.groupStart),
    groupEnd: conditionGroupCount(row.groupEnd),
  }));
  rows.forEach((row, index) => {
    if (!row?.groupPrevious || row.groupStart != null || row.groupEnd != null) return;
    if (index === 0) {
      if (conditionPrimaryOpenGroup && conditionGroupCount(conditionPrimaryOpenGroup.value) === 0) {
        conditionPrimaryOpenGroup.value = "1";
      }
    } else {
      normalized[index - 1].groupStart = Math.max(1, normalized[index - 1].groupStart);
    }
    normalized[index].groupEnd = Math.max(1, normalized[index].groupEnd);
  });
  return normalized;
}

function conditionExtraRowElement(row, index) {
  const number = index + 2;
  const fieldset = document.createElement("fieldset");
  fieldset.className = "condition-row condition-row-extra";
  fieldset.dataset.conditionIndex = String(index);
  fieldset.setAttribute("aria-selected", index === activeConditionRowIndex ? "true" : "false");

  const legend = document.createElement("legend");
  legend.textContent = tf("condition.legend", { number });
  fieldset.append(legend);

  const joinLabel = document.createElement("label");
  joinLabel.className = "condition-join-control";
  joinLabel.append(conditionLabelText("condition.join"));
  const joinSelect = document.createElement("select");
  joinSelect.className = "condition-join-select";
  joinSelect.dataset.conditionField = "join";
  joinSelect.setAttribute("aria-label", tf("condition.joinAria", { number }));
  for (const value of ["AND", "OR"]) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = t(value === "OR" ? "condition.join.or" : "condition.join.and");
    joinSelect.append(option);
  }
  joinSelect.value = row.join === "OR" ? "OR" : "AND";
  joinLabel.append(joinSelect);
  fieldset.append(joinLabel);

  const openLabel = document.createElement("label");
  openLabel.className = "condition-group-open-control";
  openLabel.title = t("condition.group.openTitle");
  openLabel.append(conditionLabelText("("));
  const openSelect = conditionGroupCountSelect(
    "groupStart",
    Number(row.groupStart ?? 0),
    "(",
    tf("condition.group.openAria", { number }),
  );
  openLabel.append(openSelect);
  fieldset.append(openLabel);

  const closeLabel = document.createElement("label");
  closeLabel.className = "condition-group-close-control";
  closeLabel.title = t("condition.group.closeTitle");
  closeLabel.append(conditionLabelText(")"));
  const closeSelect = conditionGroupCountSelect(
    "groupEnd",
    Number(row.groupEnd ?? 0),
    ")",
    tf("condition.group.closeAria", { number }),
  );
  closeLabel.append(closeSelect);
  fieldset.append(closeLabel);

  const columnLabel = document.createElement("label");
  columnLabel.append(conditionLabelText("condition.column"));
  const columnSelect = document.createElement("select");
  columnSelect.className = "condition-column";
  columnSelect.dataset.conditionField = "column";
  columnSelect.setAttribute("aria-label", tf("condition.columnAria", { number }));
  populateConditionColumnSelect(columnSelect, row.column || conditionColumn.value || String(sourceColFor(selected.col)));
  columnLabel.append(columnSelect);
  fieldset.append(columnLabel);

  const operatorLabel = document.createElement("label");
  operatorLabel.append(conditionLabelText("condition.operator"));
  const operatorSelect = document.createElement("select");
  operatorSelect.className = "condition-operator";
  operatorSelect.dataset.conditionField = "operator";
  operatorSelect.setAttribute("aria-label", tf("condition.operatorAria", { number }));
  operatorSelect.append(conditionOperatorOptionsFragment());
  operatorSelect.value = row.operator || "contains";
  operatorLabel.append(operatorSelect);
  fieldset.append(operatorLabel);

  const valueLabel = document.createElement("label");
  valueLabel.append(conditionLabelText("condition.value"));
  const valueInput = document.createElement("input");
  valueInput.className = "condition-value";
  valueInput.dataset.conditionField = "value";
  valueInput.type = "text";
  valueInput.autocomplete = "off";
  valueInput.spellcheck = false;
  valueInput.setAttribute("aria-label", tf("condition.valueAria", { number }));
  valueInput.value = row.value || "";
  valueLabel.append(valueInput);
  fieldset.append(valueLabel);

  const actions = document.createElement("div");
  actions.className = "condition-row-actions";

  const rowActionLabel = document.createElement("label");
  rowActionLabel.className = "condition-row-action-menu";
  rowActionLabel.append(conditionLabelText("condition.rowAction"));
  const rowActionSelect = conditionRowActionSelect(index, number);
  rowActionLabel.append(rowActionSelect);
  const runRowActionButton = document.createElement("button");
  runRowActionButton.type = "button";
  runRowActionButton.dataset.conditionAction = "row-menu";
  runRowActionButton.textContent = t("condition.runRowAction");
  runRowActionButton.title = tf("condition.rowActionAria", { number });

  const moveUpButton = document.createElement("button");
  moveUpButton.type = "button";
  moveUpButton.dataset.command = "condition.moveRowUp";
  moveUpButton.dataset.conditionAction = "move-up";
  moveUpButton.textContent = t("condition.moveUp");
  moveUpButton.title = tf("condition.moveUpTitle", { number });

  const moveDownButton = document.createElement("button");
  moveDownButton.type = "button";
  moveDownButton.dataset.command = "condition.moveRowDown";
  moveDownButton.dataset.conditionAction = "move-down";
  moveDownButton.textContent = t("condition.moveDown");
  moveDownButton.title = tf("condition.moveDownTitle", { number });
  moveDownButton.disabled = index >= conditionExtraRows.length - 1;

  const duplicateButton = document.createElement("button");
  duplicateButton.type = "button";
  duplicateButton.dataset.command = "condition.duplicateRow";
  duplicateButton.dataset.conditionAction = "duplicate";
  duplicateButton.textContent = t("condition.duplicate");
  duplicateButton.title = tf("condition.duplicateTitle", { number });

  const groupButton = document.createElement("button");
  groupButton.type = "button";
  groupButton.dataset.command = "condition.groupRow";
  groupButton.dataset.conditionAction = "group-previous";
  groupButton.textContent = t("condition.groupPrevious");
  groupButton.title = tf("condition.groupPreviousTitle", { number });

  const ungroupButton = document.createElement("button");
  ungroupButton.type = "button";
  ungroupButton.dataset.command = "condition.ungroupRow";
  ungroupButton.dataset.conditionAction = "ungroup-previous";
  ungroupButton.textContent = t("condition.ungroupPrevious");
  ungroupButton.title = tf("condition.ungroupPreviousTitle", { number });

  const removeButton = document.createElement("button");
  removeButton.className = "condition-remove-button";
  removeButton.type = "button";
  removeButton.dataset.command = "condition.removeRow";
  removeButton.dataset.conditionAction = "remove";
  removeButton.textContent = t("condition.remove");
  removeButton.title = tf("condition.removeTitle", { number });
  actions.append(
    rowActionLabel,
    runRowActionButton,
    moveUpButton,
    moveDownButton,
    duplicateButton,
    groupButton,
    ungroupButton,
    removeButton,
  );
  fieldset.append(actions);
  return fieldset;
}

function conditionRowActionSelect(index, number) {
  const select = document.createElement("select");
  select.className = "condition-row-action-select";
  select.setAttribute("aria-label", tf("condition.rowActionAria", { number }));
  const options = [
    ["", "condition.rowAction.choose"],
    ["move-up", "condition.moveUp"],
    ["move-down", "condition.moveDown"],
    ["duplicate", "condition.duplicate"],
    ["group-previous", "condition.groupPrevious"],
    ["ungroup-previous", "condition.ungroupPrevious"],
    ["remove", "condition.remove"],
  ];
  for (const [value, labelKey] of options) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = t(labelKey);
    if (value === "move-down" && index >= conditionExtraRows.length - 1) {
      option.disabled = true;
    }
    select.append(option);
  }
  return select;
}

function conditionLabelText(key) {
  const span = document.createElement("span");
  span.textContent = key.startsWith("condition.") ? t(key) : key;
  return span;
}

function conditionGroupCountSelect(field, value, symbol, label) {
  const select = document.createElement("select");
  select.className = `condition-group-${field === "groupStart" ? "open" : "close"}`;
  select.dataset.conditionField = field;
  select.setAttribute("aria-label", label);
  for (let count = 0; count <= 3; count++) {
    const option = document.createElement("option");
    option.value = String(count);
    option.textContent = count === 0 ? "0" : symbol.repeat(count);
    select.append(option);
  }
  select.value = String(conditionGroupCount(value));
  return select;
}

function conditionGroupCount(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 0;
  return Math.max(0, Math.min(3, Math.trunc(number)));
}

function conditionBuilderRowCount() {
  if (!conditionBuilderOpen) return 0;
  return conditionBuilderRowStatesFromDOM().length;
}

function conditionBuilderGroupTotal() {
  if (!conditionBuilderOpen) return 0;
  return conditionBuilderRowStatesFromDOM().reduce(
    (count, row) => count + conditionGroupCount(row.groupStart) + conditionGroupCount(row.groupEnd),
    0,
  );
}

function normalizeConditionRowIndex(index) {
  const rowCount = conditionRows.querySelectorAll(".condition-row-extra").length;
  const value = Number.parseInt(index, 10);
  if (!Number.isInteger(value) || value < 0 || value >= rowCount) return -1;
  return value;
}

function setActiveConditionRowIndex(index) {
  activeConditionRowIndex = normalizeConditionRowIndex(index);
  document.body.dataset.conditionActiveRow = activeConditionRowIndex >= 0 ? String(activeConditionRowIndex + 2) : "";
  conditionRows.querySelectorAll(".condition-row-extra").forEach((row) => {
    row.setAttribute("aria-selected", row.dataset.conditionIndex === String(activeConditionRowIndex) ? "true" : "false");
  });
  return activeConditionRowIndex;
}

function activeConditionRowAvailable() {
  return conditionBuilderOpen && normalizeConditionRowIndex(activeConditionRowIndex) >= 0;
}

function activeConditionRowCanMoveDown() {
  const rowCount = conditionRows.querySelectorAll(".condition-row-extra").length;
  const index = normalizeConditionRowIndex(activeConditionRowIndex);
  return index >= 0 && index < rowCount - 1;
}

function activeConditionRowCanUngroup() {
  const index = normalizeConditionRowIndex(activeConditionRowIndex);
  if (index < 0) return false;
  const current = index + 1;
  const previous = current - 1;
  const rows = conditionBuilderRowStatesFromDOM();
  return conditionGroupCount(rows[previous]?.groupStart) > 0 && conditionGroupCount(rows[current]?.groupEnd) > 0;
}

function updateConditionValueState() {
  updateConditionValueInput(conditionOperator, conditionValue);
  for (const row of conditionRows.querySelectorAll(".condition-row-extra")) {
    updateConditionValueInput(
      row.querySelector(".condition-operator"),
      row.querySelector(".condition-value"),
    );
  }
  const joins = Array.from(conditionRows.querySelectorAll(".condition-join-select")).map((select) => select.value);
  const groupStarts = [conditionPrimaryOpenGroup, ...conditionRows.querySelectorAll(".condition-group-open")]
    .map((select) => conditionGroupCount(select?.value));
  const groupEnds = [conditionPrimaryCloseGroup, ...conditionRows.querySelectorAll(".condition-group-close")]
    .map((select) => conditionGroupCount(select?.value));
  const nestedCount = groupStarts.reduce((sum, count) => sum + count, 0);
  document.body.dataset.conditionGrouped = joins.join(",");
  document.body.dataset.conditionGroupOpen = groupStarts.join(",");
  document.body.dataset.conditionGroupClose = groupEnds.join(",");
  document.body.dataset.conditionNestedGroupCount = String(nestedCount);
  document.body.dataset.conditionRowCount = String(1 + conditionRows.querySelectorAll(".condition-row-extra").length);
  updateCommandState();
}

function updateConditionValueInput(operatorInput, valueInput) {
  if (!operatorInput || !valueInput) return;
  const noValue = !conditionOperatorNeedsValue(operatorInput.value);
  valueInput.disabled = noValue;
  if (noValue) valueInput.value = "";
  valueInput.placeholder = noValue ? "" : conditionValuePlaceholder(operatorInput.value);
}

function conditionOperatorNeedsValue(operator) {
  return !["blank", "notBlank", "booleanTrue", "booleanFalse"].includes(operator);
}

function conditionValuePlaceholder(operator) {
  if (operator === "between" || operator === "notBetween") return t("condition.placeholder.range");
  if (operator === "inList" || operator === "notInList") return t("condition.placeholder.list");
  if (String(operator).startsWith("date")) return t("condition.placeholder.date");
  return "";
}

function renderConditionPreview(expression = "", state = "idle") {
  if (!conditionPreviewText) return;
  const panel = conditionPreviewText.closest(".condition-preview-panel");
  const normalizedState = state === "ready" || state === "error" ? state : "idle";
  conditionPreviewText.dataset.previewState = normalizedState;
  if (panel) panel.dataset.state = normalizedState;
  conditionPreviewText.textContent = expression || t("condition.previewEmpty");
}

function clearConditionPreview() {
  renderConditionPreview("", "idle");
  document.body.dataset.conditionBuilderPreview = "";
  document.body.dataset.conditionBuilderPreviewState = "idle";
}

function markConditionPreviewDirty() {
  if (conditionPreviewText?.dataset.previewState === "ready") {
    clearConditionPreview();
  }
}

function conditionBuilderExpressionFromDOM() {
  readConditionExtraRowsFromDOM();
  const builderRows = conditionBuilderRowStatesFromDOM();
  const builders = conditionBuilderRowsFromDOM();
  const nodes = [];
  const groupedTerms = [];
  for (const [index, builder] of builders.entries()) {
    const next = conditionExpression(builder.sourceCol, builder.operator, builder.value, builder.valueInput);
    if (!next) return null;
    nodes.push({
      join: index === 0 ? "" : builder.join,
      expression: next,
    });
    groupedTerms.push({ ...builder, join: index === 0 ? "" : builder.join, expression: next });
  }
  const hasExplicitGroups = groupedTerms.some((term) => term.groupStart > 0 || term.groupEnd > 0);
  const expression = hasExplicitGroups
    ? conditionGroupedExpression(groupedTerms)
    : conditionNodesExpression(nodes);
  if (!expression) return null;
  return { builderRows, builders, expression, groupedTerms, hasExplicitGroups };
}

function previewConditionBuilder() {
  if (!documentId) return;
  const built = conditionBuilderExpressionFromDOM();
  if (!built) {
    renderConditionPreview(status.textContent || t("condition.status.chooseOperator"), "error");
    document.body.dataset.conditionBuilderPreviewState = "error";
    return;
  }
  renderConditionPreview(built.expression, "ready");
  document.body.dataset.conditionBuilderPreview = built.expression;
  document.body.dataset.conditionBuilderPreviewState = "ready";
  document.body.dataset.conditionNestedGroupCount = String(
    built.groupedTerms.reduce((sum, term) => sum + term.groupStart, 0),
  );
  document.body.dataset.conditionRowCount = String(built.builders.length);
  document.body.dataset.conditionGroupingMode = built.hasExplicitGroups ? "explicit" : "implicit";
  status.textContent = t("condition.status.previewReady");
}

async function handleConditionBuilderEnter(event) {
  if (event.key !== "Enter") return;
  event.preventDefault();
  if (event.shiftKey) {
    document.body.dataset.conditionBuilderPreviewShortcut = "shift-enter";
    previewConditionBuilder();
    return;
  }
  await applyConditionBuilder();
}

function handleConditionBuilderEscape(event) {
  if (event.key !== "Escape" || !conditionBuilderOpen) return false;
  event.preventDefault();
  event.stopPropagation();
  closeConditionBuilder("escape");
  return true;
}

function handleConditionBuilderRowShortcut(event) {
  if (!conditionBuilderOpen || !event.altKey || event.metaKey || event.ctrlKey) return false;
  const row = event.target?.closest?.(".condition-row-extra");
  if (!row || !conditionRows.contains(row)) return false;
  const index = Number(row.dataset.conditionIndex ?? -1);
  if (!Number.isInteger(index) || index < 0) return false;

  let action = "";
  if (!event.shiftKey && event.key === "ArrowUp") {
    action = "move-up";
  } else if (!event.shiftKey && event.key === "ArrowDown") {
    action = "move-down";
  } else if (event.shiftKey && event.key.toLowerCase() === "d") {
    action = "duplicate";
  } else if (event.shiftKey && event.key.toLowerCase() === "g") {
    action = "group-previous";
  } else if (event.shiftKey && event.key.toLowerCase() === "u") {
    action = "ungroup-previous";
  } else if (event.shiftKey && (event.key === "Backspace" || event.key === "Delete")) {
    action = "remove";
  }
  if (!action) return false;

  if (action === "move-down" && index >= conditionRows.querySelectorAll(".condition-row-extra").length - 1) {
    event.preventDefault();
    return true;
  }

  event.preventDefault();
  event.stopPropagation();
  document.body.dataset.conditionRowKeyboardAction = `${index + 2}:${action}`;
  setActiveConditionRowIndex(index);
  if (action === "move-up") {
    void executeCommand("condition.moveRowUp");
  } else if (action === "move-down") {
    void executeCommand("condition.moveRowDown");
  } else if (action === "group-previous") {
    void executeCommand("condition.groupRow");
  } else if (action === "ungroup-previous") {
    void executeCommand("condition.ungroupRow");
  } else if (action === "remove") {
    void executeCommand("condition.removeRow");
  } else {
    void executeCommand("condition.duplicateRow");
  }
  return true;
}

async function applyConditionBuilder() {
  if (!documentId) return;
  const built = conditionBuilderExpressionFromDOM();
  if (!built) return;
  document.body.dataset.conditionPreview = built.expression;
  document.body.dataset.conditionNestedGroupCount = String(
    built.groupedTerms.reduce((sum, term) => sum + term.groupStart, 0),
  );
  document.body.dataset.conditionRowCount = String(built.builders.length);
  document.body.dataset.conditionGroupingMode = built.hasExplicitGroups ? "explicit" : "implicit";
  renderConditionPreview(built.expression, "ready");
  commandInput.value = `where ${built.expression}`;
  closeConditionBuilder("apply");
  const visibleCol = visibleColForSource(Number(conditionColumn.value));
  await applyFilterRequest(
    { documentId, mode: "sql", expression: built.expression },
    t("condition.filterLabel"),
    visibleCol >= 0 ? visibleCol : selected.col,
    {
      matched: "condition.status.matched",
      failed: "condition.status.failed",
    },
    { builderRows: built.builderRows },
  );
}

function addConditionRow() {
  readConditionExtraRowsFromDOM();
  conditionExtraRows.push({
    join: "AND",
    column: conditionColumn.value || String(sourceColFor(selected.col)),
    operator: "contains",
    value: "",
    groupStart: 0,
    groupEnd: 0,
  });
  renderConditionExtraRows();
  const valueInput = conditionRows.querySelector(".condition-row-extra:last-child .condition-value");
  valueInput?.focus();
}

function useConditionTemplate() {
  if (!documentId) return;
  const template = conditionTemplateSelect.value;
  if (!template) {
    status.textContent = t("condition.status.chooseQuick");
    return;
  }
  const draft = conditionTemplateDraft(template);
  if (!draft) return;
  conditionColumn.value = String(draft.column);
  conditionOperator.value = draft.operator;
  conditionValue.value = draft.value ?? "";
  updateConditionValueState();
  document.body.dataset.conditionTemplate = `${template}:${columns.find((column) => column.sourceCol === draft.column)?.name || draft.column}:${draft.operator}:${String(draft.value ?? "").slice(0, 80)}`;
  const expression = conditionExpression(draft.column, draft.operator, draft.value ?? "", conditionValue);
  document.body.dataset.conditionPreview = expression;
  document.body.dataset.conditionBuilderPreview = expression;
  document.body.dataset.conditionBuilderPreviewState = expression ? "ready" : "error";
  renderConditionPreview(expression, expression ? "ready" : "error");
  status.textContent = tf("condition.status.ready", { label: conditionTemplateLabel(template) });
  conditionValue.focus();
  if (conditionOperatorNeedsValue(draft.operator)) conditionValue.select();
}

function conditionTemplateDraft(template) {
  const activeColumn = sourceColFor(selected.col);
  if (!Number.isInteger(activeColumn) || activeColumn < 0) {
    status.textContent = t("condition.status.selectCell");
    return null;
  }
  const value = cellDisplayTruncated(selected.row, selected.col) ? "" : String(valueAt(selected.row, selected.col) ?? "");
  switch (template) {
    case "selectedEquals":
      return { column: activeColumn, operator: "equals", value };
    case "selectedContains":
      return { column: activeColumn, operator: "contains", value };
    case "selectedNotContains":
      return { column: activeColumn, operator: "notContains", value };
    case "selectedNotEquals":
      return { column: activeColumn, operator: "notEquals", value };
    case "activeBlank":
      return { column: activeColumn, operator: "blank", value: "" };
    case "activeNotBlank":
      return { column: activeColumn, operator: "notBlank", value: "" };
    case "activeTrue":
      return { column: activeColumn, operator: "booleanTrue", value: "" };
    case "activeFalse":
      return { column: activeColumn, operator: "booleanFalse", value: "" };
    default:
      status.textContent = t("condition.status.unsupportedQuick");
      return null;
  }
}

function conditionTemplateLabel(template) {
  const option = Array.from(conditionTemplateSelect.options).find((item) => item.value === template);
  return option?.textContent || template;
}

function removeConditionRow(index) {
  if (!Number.isInteger(index) || index < 0) return;
  readConditionExtraRowsFromDOM();
  conditionExtraRows.splice(index, 1);
  activeConditionRowIndex = Math.min(index, conditionExtraRows.length - 1);
  renderConditionExtraRows();
  conditionValue.focus();
}

function duplicateConditionRow(index) {
  if (!Number.isInteger(index) || index < 0) return;
  readConditionExtraRowsFromDOM();
  const row = conditionExtraRows[index];
  if (!row) return;
  const duplicate = {
    ...row,
    groupStart: 0,
    groupEnd: conditionGroupCount(row.groupEnd),
  };
  conditionExtraRows[index] = {
    ...row,
    groupEnd: 0,
  };
  conditionExtraRows.splice(index + 1, 0, duplicate);
  activeConditionRowIndex = index + 1;
  renderConditionExtraRows();
  const fromNumber = index + 2;
  const toNumber = fromNumber + 1;
  document.body.dataset.conditionDuplicate = `${fromNumber}->${toNumber}`;
  status.textContent = tf("condition.status.duplicated", { number: formatCount(fromNumber) });
  const valueInput = conditionRows.querySelector(`.condition-row-extra[data-condition-index="${index + 1}"] .condition-value`);
  valueInput?.focus();
}

function groupConditionWithPrevious(extraIndex, direction) {
  if (!Number.isInteger(extraIndex) || ![-1, 1].includes(direction)) return;
  const current = extraIndex + 1;
  const previous = current - 1;
  const rows = conditionBuilderRowStatesFromDOM();
  if (current < 1 || current >= rows.length || previous < 0) return;
  const previousStart = conditionGroupCount(rows[previous].groupStart);
  const currentEnd = conditionGroupCount(rows[current].groupEnd);
  const grouping = direction > 0;
  if (grouping) {
    if (previousStart >= 3 || currentEnd >= 3) return;
    rows[previous].groupStart = previousStart + 1;
    rows[current].groupEnd = currentEnd + 1;
  } else {
    if (previousStart <= 0 || currentEnd <= 0) return;
    rows[previous].groupStart = previousStart - 1;
    rows[current].groupEnd = currentEnd - 1;
  }
  setConditionBuilderRows(rows);
  activeConditionRowIndex = extraIndex;
  setActiveConditionRowIndex(activeConditionRowIndex);
  const fromNumber = previous + 1;
  const toNumber = current + 1;
  document.body.dataset.conditionGroupAction = `${grouping ? "group" : "ungroup"}:${fromNumber}-${toNumber}`;
  status.textContent = tf(
    grouping ? "condition.status.groupedPrevious" : "condition.status.ungroupedPrevious",
    {
      from: formatCount(fromNumber),
      to: formatCount(toNumber),
    },
  );
  const field = conditionRows.querySelector(`.condition-row-extra[data-condition-index="${extraIndex}"] .condition-value`);
  field?.focus();
}

function clearConditionGroups() {
  const rows = conditionBuilderRowStatesFromDOM();
  const cleared = rows.reduce(
    (count, row) => count + conditionGroupCount(row.groupStart) + conditionGroupCount(row.groupEnd),
    0,
  );
  const flattened = rows.map((row) => ({ ...row, groupStart: 0, groupEnd: 0 }));
  setConditionBuilderRows(flattened);
  document.body.dataset.conditionGroupAction = "clear";
  document.body.dataset.conditionGroupClear = `${cleared}->0`;
  document.body.dataset.conditionGroupingMode = "implicit";
  status.textContent = tf("condition.status.clearedGroups", { count: formatCount(cleared) });
  conditionValue.focus();
}

function balanceConditionGroups() {
  const rows = conditionBuilderRowStatesFromDOM();
  let depth = 0;
  let removed = 0;
  let added = 0;
  for (const row of rows) {
    const open = conditionGroupCount(row.groupStart);
    const close = conditionGroupCount(row.groupEnd);
    depth += open;
    if (close > depth) {
      removed += close - depth;
      row.groupEnd = depth;
      depth = 0;
    } else {
      depth -= close;
    }
  }
  const lastRow = rows[rows.length - 1];
  if (lastRow && depth > 0) {
    const room = Math.max(0, 3 - conditionGroupCount(lastRow.groupEnd));
    const closing = Math.min(room, depth);
    if (closing > 0) {
      lastRow.groupEnd = conditionGroupCount(lastRow.groupEnd) + closing;
      added += closing;
      depth -= closing;
    }
  }
  for (let index = rows.length - 1; index >= 0 && depth > 0; index--) {
    const open = conditionGroupCount(rows[index].groupStart);
    const removing = Math.min(open, depth);
    if (removing > 0) {
      rows[index].groupStart = open - removing;
      removed += removing;
      depth -= removing;
    }
  }
  if (removed === 0 && added === 0) {
    status.textContent = t("condition.status.groupsAlreadyBalanced");
  } else {
    setConditionBuilderRows(rows);
    document.body.dataset.conditionGroupAction = "balance";
    document.body.dataset.conditionGroupBalance = `${removed}:${added}`;
    document.body.dataset.conditionGroupingMode = rows.some((row) => row.groupStart > 0 || row.groupEnd > 0)
      ? "explicit"
      : "implicit";
    status.textContent = tf("condition.status.balancedGroups", {
      removed: formatCount(removed),
      added: formatCount(added),
    });
  }
  conditionValue.focus();
}

function runConditionTreeAction() {
  const action = conditionTreeActionSelect?.value || "";
  document.body.dataset.conditionTreeMenuAction = action;
  const commandByAction = {
    groupAll: "condition.groupAll",
    allAnd: "condition.allAnd",
    allOr: "condition.allOr",
    balance: "condition.balanceGroups",
    clearGroups: "condition.clearGroups",
  };
  const commandID = commandByAction[action];
  if (commandID) {
    void executeCommand(commandID);
  } else {
    status.textContent = t("condition.status.chooseTreeAction");
    conditionTreeActionSelect?.focus();
  }
}

function runConditionRowMenuAction(extraIndex, action) {
  const number = extraIndex + 2;
  document.body.dataset.conditionRowMenuAction = `${number}:${action || ""}`;
  setActiveConditionRowIndex(extraIndex);
  if (!action) {
    status.textContent = tf("condition.status.chooseRowAction", { number: formatCount(number) });
    const select = conditionRows.querySelector(`.condition-row-extra[data-condition-index="${extraIndex}"] .condition-row-action-select`);
    select?.focus();
    return;
  }
  const commandByAction = {
    remove: "condition.removeRow",
    duplicate: "condition.duplicateRow",
    "group-previous": "condition.groupRow",
    "ungroup-previous": "condition.ungroupRow",
    "move-up": "condition.moveRowUp",
    "move-down": "condition.moveRowDown",
  };
  const commandID = commandByAction[action];
  if (commandID) {
    void executeCommand(commandID);
  }
}

function groupAllConditionRows() {
  const rows = conditionBuilderRowStatesFromDOM();
  if (rows.length < 2) {
    status.textContent = t("condition.status.addConditionFirst");
    return;
  }
  const firstStart = conditionGroupCount(rows[0].groupStart);
  const lastIndex = rows.length - 1;
  const lastEnd = conditionGroupCount(rows[lastIndex].groupEnd);
  if (firstStart >= 3 || lastEnd >= 3) {
    status.textContent = t("condition.status.maxGroups");
    return;
  }
  rows[0].groupStart = firstStart + 1;
  rows[lastIndex].groupEnd = lastEnd + 1;
  setConditionBuilderRows(rows);
  document.body.dataset.conditionGroupAction = `group-all:${rows.length}`;
  document.body.dataset.conditionGroupAll = `${rows.length}:${rows[0].groupStart}:${rows[lastIndex].groupEnd}`;
  document.body.dataset.conditionGroupingMode = "explicit";
  status.textContent = tf("condition.status.groupedAll", { count: formatCount(rows.length) });
  conditionValue.focus();
}

function setAllConditionJoins(join) {
  const normalizedJoin = join === "OR" ? "OR" : "AND";
  const rows = conditionBuilderRowStatesFromDOM();
  if (rows.length < 2) {
    status.textContent = t("condition.status.addConditionFirst");
    return;
  }
  for (let index = 1; index < rows.length; index++) {
    rows[index].join = normalizedJoin;
  }
  setConditionBuilderRows(rows);
  document.body.dataset.conditionJoinAction = `all-${normalizedJoin.toLowerCase()}:${rows.length - 1}`;
  document.body.dataset.conditionGrouped = rows.slice(1).map((row) => row.join).join(",");
  status.textContent = t(normalizedJoin === "OR" ? "condition.status.allOr" : "condition.status.allAnd");
  conditionValue.focus();
}

function moveConditionRow(extraIndex, direction) {
  if (!Number.isInteger(extraIndex) || ![-1, 1].includes(direction)) return;
  const from = extraIndex + 1;
  const rows = conditionBuilderRowStatesFromDOM();
  const to = from + direction;
  if (from < 1 || from >= rows.length || to < 0 || to >= rows.length) return;
  const connector = rows[from].join || rows[to].join || "AND";
  [rows[from], rows[to]] = [rows[to], rows[from]];
  rows[0].join = "";
  for (let index = 1; index < rows.length; index++) {
    rows[index].join = rows[index].join || "AND";
  }
  if (to === 0 && rows[1]) {
    rows[1].join = connector;
  }
  setConditionBuilderRows(rows);
  activeConditionRowIndex = to - 1;
  setActiveConditionRowIndex(activeConditionRowIndex);
  document.body.dataset.conditionReorder = `${from + 1}->${to + 1}`;
  status.textContent = tf("condition.status.reordered", {
    from: formatCount(from + 1),
    to: formatCount(to + 1),
  });
  const movedField = to === 0
    ? conditionValue
    : conditionRows.querySelector(`.condition-row-extra[data-condition-index="${to - 1}"] .condition-value`);
  movedField?.focus();
}

function readConditionExtraRowsFromDOM() {
  conditionExtraRows = Array.from(conditionRows.querySelectorAll(".condition-row-extra")).map((row) => ({
    join: row.querySelector(".condition-join-select")?.value === "OR" ? "OR" : "AND",
    column: row.querySelector(".condition-column")?.value || "",
    operator: row.querySelector(".condition-operator")?.value || "contains",
    value: row.querySelector(".condition-value")?.value || "",
    groupStart: conditionGroupCount(row.querySelector(".condition-group-open")?.value),
    groupEnd: conditionGroupCount(row.querySelector(".condition-group-close")?.value),
  }));
}

function conditionBuilderRowStatesFromDOM() {
  readConditionExtraRowsFromDOM();
  return [
    {
      join: "",
      column: conditionColumn.value,
      operator: conditionOperator.value,
      value: conditionValue.value,
      groupStart: conditionGroupCount(conditionPrimaryOpenGroup?.value),
      groupEnd: conditionGroupCount(conditionPrimaryCloseGroup?.value),
    },
    ...conditionExtraRows.map((row) => ({ ...row })),
  ];
}

function setConditionBuilderRows(rows) {
  const [primary, ...extras] = rows;
  if (!primary) return;
  setSelectExistingValue(conditionColumn, primary.column, String(sourceColFor(selected.col)));
  setSelectExistingValue(conditionOperator, primary.operator, "contains");
  conditionValue.value = primary.value || "";
  if (conditionPrimaryOpenGroup) conditionPrimaryOpenGroup.value = String(conditionGroupCount(primary.groupStart));
  if (conditionPrimaryCloseGroup) conditionPrimaryCloseGroup.value = String(conditionGroupCount(primary.groupEnd));
  conditionExtraRows = extras.map((row) => ({
    join: row.join === "OR" ? "OR" : "AND",
    column: row.column || "",
    operator: row.operator || "contains",
    value: row.value || "",
    groupStart: conditionGroupCount(row.groupStart),
    groupEnd: conditionGroupCount(row.groupEnd),
  }));
  renderConditionExtraRows();
}

function normalizeConditionBuilderRows(rows) {
  if (!Array.isArray(rows)) return [];
  return rows
    .map((row, index) => {
      if (!row || typeof row !== "object") return null;
      const column = String(row.column ?? "");
      const operator = String(row.operator ?? "contains");
      if (!column || !conditionOperatorLabelKeys()[operator]) return null;
      return {
        join: index === 0 ? "" : (row.join === "OR" ? "OR" : "AND"),
        column,
        operator,
        value: String(row.value ?? ""),
        groupStart: conditionGroupCount(row.groupStart),
        groupEnd: conditionGroupCount(row.groupEnd),
      };
    })
    .filter(Boolean);
}

function setSelectExistingValue(select, value, fallback = "") {
  if (!select) return;
  const raw = String(value ?? "");
  if ([...select.options].some((option) => option.value === raw)) {
    select.value = raw;
    return;
  }
  const fallbackValue = String(fallback ?? "");
  if (fallbackValue && [...select.options].some((option) => option.value === fallbackValue)) {
    select.value = fallbackValue;
    return;
  }
  if (select.options.length > 0) select.selectedIndex = 0;
}

function conditionBuilderRowsFromDOM() {
  return [
    {
      join: "",
      sourceCol: Number(conditionColumn.value),
      operator: conditionOperator.value,
      value: conditionValue.value,
      valueInput: conditionValue,
      groupStart: conditionGroupCount(conditionPrimaryOpenGroup?.value),
      groupEnd: conditionGroupCount(conditionPrimaryCloseGroup?.value),
    },
    ...Array.from(conditionRows.querySelectorAll(".condition-row-extra")).map((row) => conditionExtraBuilderFromElement(row)),
  ];
}

function conditionExtraBuilderFromElement(row) {
  return {
    join: row.querySelector(".condition-join-select")?.value === "OR" ? "OR" : "AND",
    sourceCol: Number(row.querySelector(".condition-column")?.value),
    operator: row.querySelector(".condition-operator")?.value,
    value: row.querySelector(".condition-value")?.value ?? "",
    valueInput: row.querySelector(".condition-value"),
    groupStart: conditionGroupCount(row.querySelector(".condition-group-open")?.value),
    groupEnd: conditionGroupCount(row.querySelector(".condition-group-close")?.value),
  };
}

function conditionGroupedExpression(terms) {
  let depth = 0;
  const parts = [];
  for (const [index, term] of terms.entries()) {
    const open = conditionGroupCount(term.groupStart);
    const close = conditionGroupCount(term.groupEnd);
    depth += open;
    if (close > depth) {
      status.textContent = tf("condition.status.tooManyCloses", { number: index + 1 });
      term.valueInput?.focus();
      return "";
    }
    const condition = `${"(".repeat(open)}${term.expression}${")".repeat(close)}`;
    parts.push(index === 0 ? condition : `${term.join} ${condition}`);
    depth -= close;
  }
  if (depth !== 0) {
    status.textContent = t("condition.status.closeGroups");
    const lastInput = terms[terms.length - 1]?.valueInput;
    lastInput?.focus();
    return "";
  }
  return parts.join(" ");
}

function conditionNodesExpression(nodes) {
  if (!nodes.length) return "";
  let expression = nodes[0].expression;
  for (const node of nodes.slice(1)) {
    expression = `(${expression}) ${node.join} (${node.expression})`;
  }
  return expression;
}

function conditionExpression(sourceCol, operator, value, valueInput = conditionValue, sqlite = false) {
  if (!Number.isInteger(sourceCol) || sourceCol < 0) {
    status.textContent = t("condition.status.chooseColumn");
    return "";
  }
  const identifier = sqlColumnIdentifier(sourceCol);
  const needsValue = conditionOperatorNeedsValue(operator);
  if (needsValue && value === "") {
    status.textContent = t("condition.status.enterValue");
    valueInput.focus();
    return "";
  }
  switch (operator) {
    case "contains":
      return likeConditionExpression(identifier, value, { prefixAny: true, suffixAny: true });
    case "notContains":
      return likeConditionExpression(identifier, value, { prefixAny: true, suffixAny: true, negate: true });
    case "equals":
      return `${identifier} = ${sqlStringLiteral(value)}`;
    case "notEquals":
      return `${identifier} <> ${sqlStringLiteral(value)}`;
    case "inList":
      return listConditionExpression(identifier, value, valueInput, false);
    case "notInList":
      return listConditionExpression(identifier, value, valueInput, true);
    case "startsWith":
      return likeConditionExpression(identifier, value, { suffixAny: true });
    case "endsWith":
      return likeConditionExpression(identifier, value, { prefixAny: true });
    case "blank":
      return `${identifier} = ''`;
    case "notBlank":
      return `${identifier} <> ''`;
    case "booleanTrue":
      return booleanConditionExpression(identifier, true);
    case "booleanFalse":
      return booleanConditionExpression(identifier, false);
    case "dateEquals":
      return dateConditionExpression(identifier, "=", value, valueInput, sqlite);
    case "dateBefore":
      return dateConditionExpression(identifier, "<", value, valueInput, sqlite);
    case "dateAfter":
      return dateConditionExpression(identifier, ">", value, valueInput, sqlite);
    case "dateOnOrBefore":
      return dateConditionExpression(identifier, "<=", value, valueInput, sqlite);
    case "dateOnOrAfter":
      return dateConditionExpression(identifier, ">=", value, valueInput, sqlite);
    case "gt":
      return comparisonConditionExpression(identifier, ">", value, sqlite);
    case "gte":
      return comparisonConditionExpression(identifier, ">=", value, sqlite);
    case "lt":
      return comparisonConditionExpression(identifier, "<", value, sqlite);
    case "lte":
      return comparisonConditionExpression(identifier, "<=", value, sqlite);
    case "between":
      return rangeConditionExpression(identifier, value, valueInput, false, sqlite);
    case "notBetween":
      return rangeConditionExpression(identifier, value, valueInput, true, sqlite);
    default:
      status.textContent = t("condition.status.chooseOperator");
      return "";
  }
}

function comparisonConditionExpression(identifier, operator, value, sqlite) {
  const literal = sqlComparisonLiteral(value);
  // SQLite source columns are TEXT; explicit numeric Builder rules need a cast.
  const operand = sqlite && !literal.startsWith("'") ? `CAST(${identifier} AS REAL)` : identifier;
  return `${operand} ${operator} ${literal}`;
}

function rangeConditionExpression(identifier, value, valueInput, negate, sqlite = false) {
  const range = conditionRangeParts(value);
  if (!range) {
    status.textContent = t("condition.status.enterRange");
    valueInput.focus();
    return "";
  }
  const expression = `(${comparisonConditionExpression(identifier, ">=", range[0], sqlite)} AND ${comparisonConditionExpression(identifier, "<=", range[1], sqlite)})`;
  return negate ? `NOT ${expression}` : expression;
}

function listConditionExpression(identifier, value, valueInput, negate) {
  const values = conditionListValues(value);
  if (!values.length) {
    status.textContent = t("condition.status.enterList");
    valueInput.focus();
    return "";
  }
  const operator = negate ? "NOT IN" : "IN";
  return `${identifier} ${operator} (${values.map(sqlStringLiteral).join(", ")})`;
}

function conditionListValues(value) {
  const values = [];
  let current = "";
  let quoted = false;
  const raw = String(value ?? "");
  for (let index = 0; index < raw.length; index++) {
    const char = raw[index];
    if (quoted) {
      if (char === '"' && raw[index + 1] === '"') {
        current += '"';
        index += 1;
      } else if (char === '"') {
        quoted = false;
      } else {
        current += char;
      }
      continue;
    }
    if (char === '"') {
      quoted = true;
    } else if (char === "," || char === "\n") {
      const next = current.trim();
      if (next) values.push(next);
      current = "";
    } else {
      current += char;
    }
  }
  const last = current.trim();
  if (last) values.push(last);
  return values;
}

function conditionRangeParts(value) {
  const raw = String(value ?? "").trim();
  const match = raw.match(/^(.+?)(?:\s*\.\.\s*|\s+to\s+|\s*,\s*)(.+)$/i);
  if (!match) return null;
  const lower = match[1].trim();
  const upper = match[2].trim();
  return lower && upper ? [lower, upper] : null;
}

function booleanConditionExpression(identifier, expected) {
  return `${identifier} IS ${expected ? "TRUE" : "FALSE"}`;
}

function likeConditionExpression(identifier, value, options = {}) {
  const escaped = escapeLikePatternLiteral(value);
  const pattern = `${options.prefixAny ? "%" : ""}${escaped}${options.suffixAny ? "%" : ""}`;
  return `${identifier} ${options.negate ? "NOT " : ""}LIKE ${sqlStringLiteral(pattern)} ESCAPE '!'`;
}

function escapeLikePatternLiteral(value) {
  return String(value).replace(/[!%_]/g, (char) => `!${char}`);
}

function dateConditionExpression(identifier, operator, value, valueInput, sqlite = false) {
  const date = normalizedDateLiteral(value);
  if (!date) {
    status.textContent = t("condition.status.enterDate");
    valueInput.focus();
    return "";
  }
  if (sqlite) return `date(${identifier}) ${operator} '${date}'`;
  const parsed = `TRY_CAST(${identifier} AS date)`;
  return `(${parsed} IS NOT NULL AND ${parsed} ${operator} DATE '${date}')`;
}

function normalizedDateLiteral(value) {
  const raw = String(value ?? "").trim();
  const match = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return "";
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() + 1 !== month ||
    date.getUTCDate() !== day
  ) {
    return "";
  }
  return raw;
}

function sqlColumnIdentifier(sourceCol) {
  const name = columnNameForSource(sourceCol);
  if (!metadata?.dialect?.hasHeader || !name || allColumns.find(column => column.sourceCol === sourceCol)?.nameTruncated || /^Column \d+$/.test(name)) {
    return `c${sourceCol + 1}`;
  }
  return `"${String(name).replaceAll('"', '""')}"`;
}

function sqlStringLiteral(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function sqlComparisonLiteral(value) {
  const trimmed = String(value).trim();
  return /^-?\d+(?:\.\d+)?$/.test(trimmed) ? trimmed : sqlStringLiteral(value);
}

function renderCommandPalette() {
  const query = paletteInput.value.trim().toLowerCase();
  paletteItems = scoredPaletteCommands(query);
  if (paletteIndex >= paletteItems.length) paletteIndex = Math.max(0, paletteItems.length - 1);
  if (!paletteItems.length) {
    paletteList.replaceChildren(emptyPaletteNode(t("command.noMatches")));
    return;
  }
  const fragment = document.createDocumentFragment();
  paletteItems.forEach((command, index) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = index === paletteIndex ? "palette-item active" : "palette-item";
    button.disabled = isCommandDisabled(command);
    button.setAttribute("role", "option");
    button.setAttribute("aria-selected", String(index === paletteIndex));

    const title = document.createElement("strong");
    title.textContent = localizedCommandTitle(command);
    const description = document.createElement("span");
    description.textContent = localizedCommandDescription(command);
    const shortcut = document.createElement("kbd");
    shortcut.textContent = effectiveShortcut(command);
    button.append(title, description, shortcut);
    button.addEventListener("mouseenter", () => {
      paletteIndex = index;
      renderCommandPalette();
    });
    button.addEventListener("click", () => executePaletteCommand(command.id));
    fragment.append(button);
  });
  paletteList.replaceChildren(fragment);
}

function scoredPaletteCommands(query) {
  const history = commandHistory();
  const recentRank = new Map(history.map((id, index) => [id, history.length - index]));
  return Array.from(commandsById.values())
    .filter((command) => command.implemented !== false)
    .map((command) => ({
      command,
      score: query ? commandFuzzyScore(command, query) : recentRank.get(command.id) ?? 0,
    }))
    .filter((entry) => !query || entry.score > 0)
    .sort((left, right) =>
      right.score - left.score ||
      commandTitle(left.command).localeCompare(commandTitle(right.command)),
    )
    .map((entry) => entry.command);
}

function commandFuzzyScore(command, query) {
  const values = [
    command.id,
    command.title,
    command.description,
    localizedCommandTitle(command),
    localizedCommandDescription(command),
    ...(command.aliases ?? []),
  ].filter(Boolean);
  let best = 0;
  for (const value of values) {
    const score = fuzzyScore(String(value).toLowerCase(), query);
    if (score > best) best = score;
  }
  return best;
}

function fuzzyScore(value, query) {
  if (!query) return 1;
  if (value === query) return 10000;
  if (value.startsWith(query)) return 8000 - value.length;
  const index = value.indexOf(query);
  if (index >= 0) return 6000 - index * 8 - value.length;

  let queryIndex = 0;
  let gap = 0;
  let previousMatch = -1;
  for (let valueIndex = 0; valueIndex < value.length && queryIndex < query.length; valueIndex++) {
    if (value[valueIndex] !== query[queryIndex]) continue;
    if (previousMatch >= 0) gap += valueIndex - previousMatch - 1;
    previousMatch = valueIndex;
    queryIndex++;
  }
  if (queryIndex !== query.length) return 0;
  return Math.max(1, 3000 - gap * 16 - value.length);
}

function commandTitle(command) {
  return localizedCommandTitle(command);
}

function commandHistory() {
  try {
    const parsed = JSON.parse(localStorage.getItem(commandHistoryStorageKey) || "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((id) => typeof id === "string" && commandsById.has(id))
      .slice(0, commandHistoryLimit);
  } catch {
    return [];
  }
}

function rememberCommand(commandID) {
  if (commandID === "command.palette" || !commandsById.has(commandID)) return;
  const next = [
    commandID,
    ...commandHistory().filter((id) => id !== commandID),
  ].slice(0, commandHistoryLimit);
  try {
    localStorage.setItem(commandHistoryStorageKey, JSON.stringify(next));
  } catch {
    status.textContent = localizedCommandStatus("historySaveFailed");
  }
}

function emptyPaletteNode(message) {
  const node = document.createElement("div");
  node.className = "profile-empty";
  node.textContent = message;
  return node;
}

async function executePaletteCommand(commandID) {
  const command = commandsById.get(commandID);
  if (!command || isCommandDisabled(command)) {
    status.textContent = command
      ? localizedCommandStatus("unavailable", { command: localizedCommandTitle(command) })
      : localizedCommandStatus("genericUnavailable");
    return;
  }
  closeCommandPalette();
  await executeCommand(commandID);
}

function loadLastCommandMacro() {
  try {
    const parsed = JSON.parse(localStorage.getItem(commandMacroStorageKey) || "[]");
    return normalizeCommandMacro(parsed);
  } catch {
    return [];
  }
}

function normalizeCommandMacro(value) {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => String(item || "").trim())
    .filter((item) => item && !macroControlCommandIDs.has(item))
    .slice(0, 64);
}

function syncCommandMacroState() {
  document.body.dataset.macroRecording = String(macroRecording);
  document.body.dataset.macroLength = String(macroRecording ? macroDraftCommands.length : lastCommandMacro.length);
  document.body.dataset.macroLast = lastCommandMacro.join(",");
  renderMacroManager();
}

function renderMacroManager() {
  if (!macroSummary) return;
  const sequence = macroRecording ? macroDraftCommands : lastCommandMacro;
  const labels = sequence.map((commandID) => localizedCommandLabel(commandID, commandID));
  const emptyLabel = t("macro.none");
  macroSummary.textContent = labels.length ? labels.join(" -> ") : emptyLabel;
  macroSummary.title = sequence.join(",") || emptyLabel;
  if (playMacroButton) playMacroButton.disabled = !lastCommandMacro.length;
  if (clearMacroButton) clearMacroButton.disabled = !lastCommandMacro.length && !macroDraftCommands.length;
  document.body.dataset.macroSummary = labels.join(" -> ");
}

function recordMacroCommand(commandID) {
  if (!macroRecording || macroPlaybackActive || macroControlCommandIDs.has(commandID)) return;
  macroDraftCommands = normalizeCommandMacro([...macroDraftCommands, commandID]);
  document.body.dataset.macroLength = String(macroDraftCommands.length);
  document.body.dataset.macroDraft = macroDraftCommands.join(",");
}

function startMacroRecording() {
  macroRecording = true;
  macroDraftCommands = [];
  delete document.body.dataset.macroPlayback;
  document.body.dataset.macroDraft = "";
  syncCommandMacroState();
  status.textContent = t("macro.status.started");
}

function stopMacroRecording() {
  if (!macroRecording) {
    status.textContent = t("macro.status.inactive");
    syncCommandMacroState();
    return;
  }
  macroRecording = false;
  lastCommandMacro = normalizeCommandMacro(macroDraftCommands);
  localStorage.setItem(commandMacroStorageKey, JSON.stringify(lastCommandMacro));
  document.body.dataset.macroDraft = "";
  syncCommandMacroState();
  status.textContent = lastCommandMacro.length
    ? tf("macro.status.saved", { count: formatCount(lastCommandMacro.length) })
    : t("macro.status.savedEmpty");
}

function clearLastCommandMacro() {
  macroRecording = false;
  macroDraftCommands = [];
  lastCommandMacro = [];
  localStorage.removeItem(commandMacroStorageKey);
  delete document.body.dataset.macroDraft;
  delete document.body.dataset.macroPlayback;
  syncCommandMacroState();
  status.textContent = t("macro.status.cleared");
}

async function playLastCommandMacro() {
  const sequence = normalizeCommandMacro(lastCommandMacro.length ? lastCommandMacro : loadLastCommandMacro());
  if (!sequence.length) {
    status.textContent = t("macro.status.emptyPlay");
    syncCommandMacroState();
    return;
  }
  macroPlaybackActive = true;
  document.body.dataset.macroPlayback = `running:${sequence.length}`;
  try {
    for (const commandID of sequence) {
      const command = commandsById.get(commandID);
      if (!command || isCommandDisabled(command)) {
        document.body.dataset.macroPlayback = `blocked:${commandID}`;
        status.textContent = command
          ? tf("macro.status.commandUnavailable", { command: localizedCommandTitle(command) })
          : tf("macro.status.unavailable", { command: commandID });
        return;
      }
      await executeCommand(commandID, { recordMacro: false });
    }
    lastCommandMacro = sequence;
    document.body.dataset.macroPlayback = `played:${sequence.length}`;
    status.textContent = tf("macro.status.played", { count: formatCount(sequence.length) });
  } finally {
    macroPlaybackActive = false;
    syncCommandMacroState();
  }
}

async function executeCommand(commandID, options = {}) {
  if (largeRead && (largeReadCommandBlocked(commandID) || isCommandDisabled(commandsById.get(commandID) || { id: commandID }))) {
    ensureWholeDocumentAccess();
    return;
  }
  rememberCommand(commandID);
  if (options.recordMacro !== false) recordMacroCommand(commandID);
  const sqlResultCommand = sqlResultCommandFormats[commandID];
  if (sqlResultCommand?.action === "copy") {
    await copySQLResult(sqlResultCommand.format);
    return;
  }
  if (sqlResultCommand?.action === "copySelection") {
    await copySQLSelection(sqlResultCommand.format);
    return;
  }
  if (sqlResultCommand?.action === "copyFullResult") {
    await copySQLFullResult(sqlResultCommand.format);
    return;
  }
  if (sqlResultCommand?.action === "export") {
    await exportSQLResult(sqlResultCommand.format);
    return;
  }
  if (copyRowFormatCommands.has(commandID)) {
    await copyActiveRow({ format: copyRowFormatCommands.get(commandID) });
    return;
  }
  if (copyColumnFormatCommands.has(commandID)) {
    await copyActiveColumn({ format: copyColumnFormatCommands.get(commandID) });
    return;
  }
  switch (commandID) {
    case "command.palette":
      openCommandPalette();
      break;
    case "settings.open":
      openSettingsPanel();
      break;
    case "settings.keyboardShortcuts":
      openKeyboardShortcuts();
      break;
    case "settings.exportShortcuts":
      exportShortcuts();
      break;
    case "settings.importShortcuts":
      showShortcutImportPanel();
      break;
    case "settings.checkForUpdates":
      await checkForUpdates("manual");
      break;
    case "help.aboutSupport":
      openAboutSupportPanel();
      break;
    case "macro.startRecording":
      startMacroRecording();
      break;
    case "macro.stopRecording":
      stopMacroRecording();
      break;
    case "macro.playLast":
      await playLastCommandMacro();
      break;
    case "macro.clearLast":
      clearLastCommandMacro();
      break;
    case "workbench.toggleTheme":
      cycleTheme();
      break;
    case "workbench.splitEditor":
      splitEditorGroup();
      break;
    case "workbench.closeSplitEditor":
      closeSplitEditorGroup();
      break;
    case "workbench.focusNextGroup":
      await focusNextEditorGroup();
      break;
    case "workbench.moveTabToOtherGroup":
      moveCurrentTabToOtherGroup();
      break;
    case "workbench.toggleSplitOrientation":
      toggleSplitOrientation();
      break;
    case "file.new":
      await createNewFile();
      break;
    case "file.open":
      workbench.openFileDialog();
      break;
    case "file.closeTab":
      await closeActiveOpenFileTab();
      break;
    case "file.save":
      await saveCurrentDocument();
      break;
    case "file.saveAs":
      openSaveAsDialog();
      break;
    case "file.restoreBackup":
      await openRestoreBackupPanel();
      break;
    case "file.exportView":
      await exportCurrentView();
      break;
    case "file.exportXlsx":
      await exportCurrentView("xlsx");
      break;
    case "file.toggleReadOnly":
      await toggleReadOnly();
      break;
    case "format.savePreset":
      saveCurrentFormatPreset();
      break;
    case "format.applyPreset":
      await applySelectedFormatPreset();
      break;
    case "format.switchWorksheet":
      focusWorkbookSheetSelector();
      break;
    case "format.saveRule":
      saveCurrentFormatRule();
      break;
    case "format.exportPresets":
      exportFormatPresets();
      break;
    case "format.importPresets":
      showFormatPresetImportPanel();
      break;
    case "format.applyDelimiter":
      await applyDelimiter();
      break;
    case "format.applyEncoding":
      await applyEncoding();
      break;
    case "format.applyLineEnding":
      await applyLineEnding();
      break;
    case "format.applyQuotePolicy":
      await applyQuotePolicy();
      break;
    case "format.exportQuoteRules":
      exportQuoteRules();
      break;
    case "format.importQuoteRules":
      showQuoteRulesImportPanel();
      break;
    case "format.toggleHeaderQuote":
      await toggleQuoteRule("header");
      break;
    case "format.toggleBodyQuote":
      await toggleQuoteRule("body");
      break;
    case "format.toggleColumnQuote":
      await toggleQuoteRule("column");
      break;
    case "format.toggleCellQuote":
      await toggleCellQuote();
      break;
    case "format.quoteSelection":
      await setSelectedCellQuoteOverrides("quote");
      break;
    case "format.noQuoteSelection":
      await setSelectedCellQuoteOverrides("no-quote");
      break;
    case "format.clearSelectionQuote":
      await setSelectedCellQuoteOverrides("clear");
      break;
    case "edit.undo":
      await undoCurrentDocument();
      break;
    case "edit.redo":
      await redoCurrentDocument();
      break;
    case "edit.copy":
      await copySelection("tsv");
      break;
    case "edit.copySelectedFormat":
      await copyUsingSelectedFormat();
      break;
    case "edit.copyWithHeaders":
      await copySelection("tsv", { includeHeaders: true });
      break;
    case "edit.copyRow":
      await copyActiveRow({ includeHeaders: false });
      break;
    case "edit.copyRowWithHeaders":
      await copyActiveRow({ includeHeaders: true });
      break;
    case "edit.copyColumn":
      await copyActiveColumn({ includeHeaders: false });
      break;
    case "edit.copyColumnWithHeader":
      await copyActiveColumn({ includeHeaders: true });
      break;
    case "selection.toggleHeaders":
      toggleHeaderInSelection();
      break;
    case "selection.addRange":
      addSmartSelectionRange();
      break;
    case "selection.subtractRange":
      subtractSmartSelectionRange();
      break;
    case "selection.invert":
      invertSmartSelection();
      break;
    case "selection.clearRanges":
      clearSmartSelectionRanges();
      break;
    case "selection.cycleAggregate":
      cycleAggregateMetric();
      break;
    case "selection.copyAggregate":
      await copyActiveAggregate();
      break;
    case "selection.insertAggregateRow":
      insertAggregateRow();
      break;
    case "selection.insertSumRow":
    case "selection.insertAverageRow":
    case "selection.insertMinRow":
    case "selection.insertMaxRow":
    case "selection.insertCountRow":
      insertAggregateRow(aggregateRowCommandMetrics.get(commandID));
      break;
    case "edit.copyCsv":
      await copySelection("csv");
      break;
    case "edit.copyMarkdown":
      await copySelection("markdown");
      break;
    case "edit.copyJson":
      await copySelection("json");
      break;
    case "edit.copyHtml":
      await copySelection("html");
      break;
    case "edit.copySql":
      await copySelection("sql");
      break;
    case "edit.copyLatex":
      await copySelection("latex");
      break;
    case "edit.copyRaw":
      await copySelection("raw");
      break;
    case "edit.paste":
      await pasteClipboard();
      break;
    case "edit.find":
      await focusFindInput({ run: true });
      break;
    case "edit.replacePreview":
      await previewReplace();
      break;
    case "edit.replace":
      await replaceCurrentQuery(false);
      break;
    case "edit.replaceAll":
      await replaceCurrentQuery(true);
      break;
    case "row.insert":
      await insertSelectedRow();
      break;
    case "row.delete":
      await deleteSelectedRow();
      break;
    case "row.cut":
      cutSelectedRow();
      break;
    case "row.paste":
      await pasteRowFromClipboard();
      break;
    case "row.pasteBelow":
      await pasteRowFromClipboard({ placement: "after-selection" });
      break;
    case "row.hide":
      await hideSelectedRow();
      break;
    case "row.showAll":
      await showAllRows();
      break;
    case "row.moveUp":
      await moveSelectedRow(-1);
      break;
    case "row.moveDown":
      await moveSelectedRow(1);
      break;
    case "column.insert":
      await insertSelectedColumn();
      break;
    case "column.delete":
      await deleteSelectedColumn();
      break;
    case "column.cut":
      cutSelectedColumn();
      break;
    case "column.paste":
      await pasteColumnFromClipboard();
      break;
    case "column.pasteRight":
      await pasteColumnFromClipboard({ placement: "after-selection" });
      break;
    case "column.hide":
      hideSelectedColumn();
      break;
    case "column.showAll":
      showAllHiddenColumns();
      break;
    case "column.moveLeft":
      await moveSelectedColumn(-1);
      break;
    case "column.moveRight":
      await moveSelectedColumn(1);
      break;
    case "table.transpose":
      await transposeCurrentDocument();
      break;
    case "table.toggleHeaderRow":
      await toggleHeaderRow();
      break;
    case "table.dedupeRows":
      await dedupeRows();
      break;
    case "table.dedupeColumns":
      await dedupeColumns();
      break;
    case "text.trim":
      await transformSelectedText("trim", localizedCommandLabel(commandID, "Trim Text"));
      break;
    case "text.uppercase":
      await transformSelectedText("upper", localizedCommandLabel(commandID, "Uppercase Text"));
      break;
    case "text.lowercase":
      await transformSelectedText("lower", localizedCommandLabel(commandID, "Lowercase Text"));
      break;
    case "text.snakeCase":
      await transformSelectedText("snake", localizedCommandLabel(commandID, "Snake Case"));
      break;
    case "text.kebabCase":
      await transformSelectedText("kebab", localizedCommandLabel(commandID, "Kebab Case"));
      break;
    case "text.camelCase":
      await transformSelectedText("camel", localizedCommandLabel(commandID, "Camel Case"));
      break;
    case "text.pascalCase":
      await transformSelectedText("pascal", localizedCommandLabel(commandID, "Pascal Case"));
      break;
    case "text.titleCase":
      await transformSelectedText("title", localizedCommandLabel(commandID, "Title Case"));
      break;
    case "text.fullWidth":
      await transformSelectedText("wide", localizedCommandLabel(commandID, "Full Width"));
      break;
    case "text.halfWidth":
      await transformSelectedText("narrow", localizedCommandLabel(commandID, "Half Width"));
      break;
    case "text.normalizeNFC":
      await transformSelectedText("nfc", localizedCommandLabel(commandID, "Normalize NFC"));
      break;
    case "text.normalizeNFD":
      await transformSelectedText("nfd", localizedCommandLabel(commandID, "Normalize NFD"));
      break;
    case "text.normalizeNFKC":
      await transformSelectedText("nfkc", localizedCommandLabel(commandID, "Normalize NFKC"));
      break;
    case "text.normalizeNFKD":
      await transformSelectedText("nfkd", localizedCommandLabel(commandID, "Normalize NFKD"));
      break;
    case "text.column.trim":
    case "text.column.uppercase":
    case "text.column.lowercase":
    case "text.column.snakeCase":
    case "text.column.kebabCase":
    case "text.column.camelCase":
    case "text.column.pascalCase":
    case "text.column.titleCase":
    case "text.column.fullWidth":
    case "text.column.halfWidth":
    case "text.column.normalizeNFC":
    case "text.column.normalizeNFD":
    case "text.column.normalizeNFKC":
    case "text.column.normalizeNFKD":
      await transformColumnTextForCommand(commandID);
      break;
    case "cell.swap":
      await swapSelectedCells();
      break;
    case "cell.swapUp":
      await swapCellWithNeighbor("up");
      break;
    case "cell.swapDown":
      await swapCellWithNeighbor("down");
      break;
    case "cell.swapLeft":
      await swapCellWithNeighbor("left");
      break;
    case "cell.swapRight":
      await swapCellWithNeighbor("right");
      break;
    case "cell.openLink":
      openSelectedCellLink();
      break;
    case "cell.joinHorizontal":
      await joinSelectedCells("horizontal");
      break;
    case "cell.splitHorizontal":
      await splitActiveCell("horizontal");
      break;
    case "cell.joinVertical":
      await joinSelectedCells("vertical");
      break;
    case "cell.splitVertical":
      await splitActiveCell("vertical");
      break;
    case "cell.fillDown":
      autoFillSelection("down");
      break;
    case "cell.fillRight":
      autoFillSelection("right");
      break;
    case "cell.fillUp":
      autoFillSelection("up");
      break;
    case "cell.fillLeft":
      autoFillSelection("left");
      break;
    case "view.filter":
      await filterCurrentQuery();
      break;
    case "view.filterBuilder":
      openConditionBuilder();
      break;
    case "view.editFilterBuilder":
      openActiveFilterInBuilder();
      break;
    case "view.openFilterInSQL":
      openActiveFilterInSQL();
      break;
    case "condition.addRow":
      addConditionRow();
      break;
    case "condition.useTemplate":
      useConditionTemplate();
      break;
    case "condition.preview":
      previewConditionBuilder();
      break;
    case "condition.apply":
      await applyConditionBuilder();
      break;
    case "condition.groupAll":
      groupAllConditionRows();
      break;
    case "condition.allAnd":
      setAllConditionJoins("AND");
      break;
    case "condition.allOr":
      setAllConditionJoins("OR");
      break;
    case "condition.balanceGroups":
      balanceConditionGroups();
      break;
    case "condition.clearGroups":
      clearConditionGroups();
      break;
    case "condition.moveRowUp":
      moveConditionRow(activeConditionRowIndex, -1);
      break;
    case "condition.moveRowDown":
      moveConditionRow(activeConditionRowIndex, 1);
      break;
    case "condition.duplicateRow":
      duplicateConditionRow(activeConditionRowIndex);
      break;
    case "condition.groupRow":
      groupConditionWithPrevious(activeConditionRowIndex, 1);
      break;
    case "condition.ungroupRow":
      groupConditionWithPrevious(activeConditionRowIndex, -1);
      break;
    case "condition.removeRow":
      removeConditionRow(activeConditionRowIndex);
      break;
    case "view.saveFilter":
      await saveActiveFilter();
      break;
    case "view.saveSort":
      await saveActiveSort();
      break;
    case "view.saveCombined":
      await saveActiveSort(true);
      break;
    case "view.removeLastSortKey":
      await removeLastSortKey();
      break;
    case "view.exportSavedSets":
      exportSavedViews();
      break;
    case "view.importSavedSets":
      showSavedViewImportPanel();
      break;
    case "view.sort":
      await sortSelectedColumn();
      break;
    case "column.sortAscending":
    case "column.sortDescending":
    case "column.sortLengthAscending":
    case "column.sortLengthDescending":
    case "column.addSortAscending":
    case "column.addSortDescending":
      await sortActiveColumnForCommand(commandID);
      break;
    case "column.filterBySelectedValue":
    case "column.filterBlanks":
    case "column.filterNonBlanks":
      await filterActiveColumnForCommand(commandID);
      break;
    case "view.clear":
      if (conditionBuilderOpen) closeConditionBuilder("clear");
      await clearView();
      break;
    case "view.sql":
      setViewMode("sql");
      break;
    case "sql.openResult":
      await openSQLResultAsDocument();
      break;
    case "sql.copyCell":
      await copySQLContextCell();
      break;
    case "sql.copyRow":
      await copySQLContextRow(false);
      break;
    case "sql.copyRowWithHeaders":
      await copySQLContextRow(true);
      break;
    case "sql.copyColumn":
      await copySQLContextColumn(false);
      break;
    case "sql.copyColumnWithHeader":
      await copySQLContextColumn(true);
      break;
    case "sql.clearSelection":
      clearSQLResultSelection();
      status.textContent = t("sql.status.selectionCleared");
      break;
    case "view.profile":
      await openProfilePanel();
      break;
    case "profile.run":
      await openProfilePanel();
      await loadProfile(true);
      break;
    case "profile.cancel":
      cancelProfileRequest();
      break;
    case "profile.toggleSchema":
      toggleProfileSchemaEditor();
      break;
    case "profile.saveSchema":
      saveProfileSchema();
      break;
    case "profile.resetSchema":
      resetProfileSchema();
      break;
    case "profile.applySavedSchema":
      applySavedProfileSchema();
      break;
    case "profile.deleteSavedSchema":
      deleteSavedProfileSchema();
      break;
    case "profile.exportSchemas":
      exportProfileSchemas();
      break;
    case "profile.importSchemas":
      showProfileSchemaImportPanel();
      break;
    case "profile.applySchemaImport":
      applyProfileSchemaImport();
      break;
    case "profile.cancelSchemaImport":
      cancelProfileSchemaImport();
      break;
    case "profile.saveRule":
      saveProfileRuleFromBuilder();
      break;
    case "profile.clearRule":
      clearProfileRuleBuilder();
      break;
    case "profile.editRule":
      editProfileRule(effectiveProfileRuleIndex());
      break;
    case "profile.duplicateRule":
      duplicateProfileRule(effectiveProfileRuleIndex());
      break;
    case "profile.moveRuleUp":
      moveProfileRule(effectiveProfileRuleIndex(), -1);
      break;
    case "profile.moveRuleDown":
      moveProfileRule(effectiveProfileRuleIndex(), 1);
      break;
    case "profile.removeRule":
      removeProfileRule(effectiveProfileRuleIndex());
      break;
    case "diff.open":
      openDiffPanel();
      break;
    default:
      status.textContent = localizedCommandStatus("noHandler", { command: commandID });
  }
}

function drawHeaders(target, width) {
  const numberHeight = Math.round(headerHeight / 2);
  const headerNameY = numberHeight + (headerHeight - numberHeight) / 2;
  target.save();
  target.beginPath();
  target.rect(0, 0, width, headerHeight);
  target.clip();
  target.fillStyle = themeColors.gridHeader;
  target.fillRect(0, 0, width, headerHeight);
  target.fillStyle = themeColors.gridGutter;
  target.fillRect(0, numberHeight, width, headerHeight - numberHeight);
  target.fillStyle = themeColors.gridGutter;
  target.fillRect(0, 0, rowNumberWidth, headerHeight);
  target.strokeStyle = themeColors.gridLine;
  target.beginPath();
  target.moveTo(0, headerHeight - 0.5);
  target.lineTo(width, headerHeight - 0.5);
  target.moveTo(rowNumberWidth + 0.5, 0);
  target.lineTo(rowNumberWidth + 0.5, headerHeight);
  target.stroke();

  target.font = "600 12px Inter, system-ui, sans-serif";
  target.textBaseline = "middle";

  if (columns.length === 0) {
    target.fillStyle = themeColors.muted;
    target.fillText("Open a CSV file", rowNumberWidth + 10, headerHeight / 2);
    target.restore();
    return;
  }

  let x = rowNumberWidth - scrollX;
  for (const [index, column] of columns.entries()) {
    if (x + column.width >= rowNumberWidth && x <= width) {
      target.save();
      target.beginPath();
      target.rect(Math.max(rowNumberWidth, x), 0, Math.max(0, x + column.width - Math.max(rowNumberWidth, x)), numberHeight);
      target.clip();
      target.font = gridBodyFont();
      target.textAlign = "center";
      target.fillStyle = themeColors.muted;
      target.fillText(String(index + 1), x + column.width / 2, numberHeight / 2);
      target.restore();
      target.fillStyle = themeColors.text;
      target.font = `600 ${editorAppearance.gridSize}px ${editorFontFamilies[editorAppearance.gridFont]}`;
      drawHeaderText(target, column.name, x, column.width, headerNameY, width);
      drawHeaderMenuGlyph(target, x, column.width, headerNameY);
      target.strokeStyle = themeColors.gridLine;
      target.beginPath();
      target.moveTo(x + column.width + 0.5, 0);
      target.lineTo(x + column.width + 0.5, headerHeight);
      target.stroke();
    }
    x += column.width;
  }
  target.beginPath();
  target.moveTo(0, numberHeight + .5);
  target.lineTo(width, numberHeight + .5);
  target.stroke();
  drawColumnReorderPreview(target, width);
  target.restore();
}

function drawColumnReorderPreview(target, canvasWidth) {
  const drag = pendingColumnReorder;
  if (!drag?.active || !columns[drag.sourceVisibleCol] || !columns[drag.targetVisibleCol]) return;
  const sourceLeft = columnLeft(drag.sourceVisibleCol);
  const sourceWidth = columns[drag.sourceVisibleCol].width;
  const targetLeft = columnLeft(drag.targetVisibleCol);
  const targetWidth = columns[drag.targetVisibleCol].width;
  const insertX = drag.targetVisibleCol > drag.sourceVisibleCol ? targetLeft + targetWidth : targetLeft;
  target.save();
  const sourceX = Math.max(rowNumberWidth, sourceLeft);
  const sourceRight = Math.min(canvasWidth, sourceLeft + sourceWidth);
  if (sourceRight > sourceX) {
    target.globalAlpha = 0.18;
    target.fillStyle = themeColors.accent;
    target.fillRect(sourceX, 0, sourceRight - sourceX, headerHeight);
  }
  target.globalAlpha = 1;
  target.strokeStyle = themeColors.accent;
  target.lineWidth = 3;
  target.beginPath();
  target.moveTo(Math.max(rowNumberWidth, Math.min(canvasWidth, insertX)) + 0.5, 0);
  target.lineTo(Math.max(rowNumberWidth, Math.min(canvasWidth, insertX)) + 0.5, headerHeight);
  target.stroke();
  target.restore();
}

function drawHeaderText(target, text, x, columnWidth, y, canvasWidth) {
  const left = Math.max(x + 8, rowNumberWidth + 8);
  const right = Math.min(x + columnWidth - 28, canvasWidth - 4);
  const width = right - left;
  if (width <= 0) return;
  target.save();
  target.beginPath();
  target.rect(left, 0, width, headerHeight);
  target.clip();
  target.fillText(text, left, y);
  target.restore();
}

function drawHeaderMenuGlyph(target, x, width, centerY) {
  const centerX = x + width - 14;
  if (centerX < rowNumberWidth + 8) return;
  target.save();
  target.fillStyle = themeColors.muted;
  target.beginPath();
  target.moveTo(centerX - 4, centerY - 2);
  target.lineTo(centerX + 4, centerY - 2);
  target.lineTo(centerX, centerY + 3);
  target.closePath();
  target.fill();
  target.restore();
}

function drawBodySeparators(width, height) {
  if (columns.length === 0 || totalRows === 0 || height <= headerHeight) return;

  ctx.save();
  ctx.beginPath();
  ctx.rect(0, headerHeight, width, height - headerHeight);
  ctx.clip();
  ctx.strokeStyle = themeColors.gridLine;
  ctx.beginPath();
  ctx.moveTo(rowNumberWidth + 0.5, headerHeight);
  ctx.lineTo(rowNumberWidth + 0.5, height);
  ctx.stroke();

  ctx.strokeStyle = themeColors.gridLineSoft;
  ctx.beginPath();
  let x = rowNumberWidth - scrollX;
  for (const column of columns) {
    const lineX = x + column.width + 0.5;
    if (lineX >= rowNumberWidth && lineX <= width) {
      ctx.moveTo(lineX, headerHeight);
      ctx.lineTo(lineX, height);
    }
    x += column.width;
  }
  const firstLine = headerHeight - scrollY % rowHeight + rowHeight;
  for (let y = firstLine; y < Math.min(height, headerHeight + totalRows * rowHeight - scrollY); y += rowHeight) {
    ctx.moveTo(0, y + 0.5);
    ctx.lineTo(width, y + 0.5);
  }
  ctx.stroke();
  ctx.restore();
}

function drawRows(width, height) {
  if (columns.length === 0 || totalRows === 0) {
    ctx.fillStyle = themeColors.muted;
    ctx.font = "13px Inter, system-ui, sans-serif";
    ctx.textBaseline = "top";
    ctx.fillText(t(documentId ? "grid.emptyRows" : "workbench.noFileOpen"), rowNumberWidth + 10, headerHeight + 14);
    return;
  }

  const firstRow = Math.max(0, Math.floor(scrollY / rowHeight));
  const yOffset = scrollY % rowHeight;
  const visibleRows = Math.ceil((height - headerHeight) / rowHeight) + 1;
  maybeLoadWindow(firstRow);

  ctx.save();
  ctx.beginPath();
  ctx.rect(0, headerHeight, width, Math.max(0, height - headerHeight));
  ctx.clip();

  ctx.font = gridBodyFont();
  ctx.textBaseline = "middle";

  for (let i = 0; i < visibleRows; i++) {
    const row = firstRow + i;
    if (row >= totalRows) break;
    const y = headerHeight + i * rowHeight - yOffset;
    const aggregateRow = aggregateRowAt(row);

    ctx.fillStyle = aggregateRow
      ? themeColors.panelSubtle
      : (row % 2 === 0 ? themeColors.gridRow : themeColors.gridRowAlt);
    ctx.fillRect(0, y, width, rowHeight);
    ctx.fillStyle = row === selected.row ? themeColors.accent : themeColors.gridGutter;
    ctx.fillRect(0, y, rowNumberWidth, rowHeight);
    ctx.fillStyle = row === selected.row ? "#ffffff" : themeColors.muted;
    ctx.textAlign = "right";
    ctx.fillText(aggregateRow ? `agg${row - sourceRowCount + 1}` : String(row + 1), rowNumberWidth - 12, y + rowHeight / 2);
    ctx.textAlign = "left";

    let x = rowNumberWidth - scrollX;
    for (let col = 0; col < columns.length; col++) {
      const column = columns[col];
      if (x + column.width >= rowNumberWidth && x <= width) {
        const hasCell = hasCellAt(row, col);
        if (!hasCell) {
          ctx.fillStyle = themeColors.gridBg;
          ctx.fillRect(x + 1, y + 1, column.width - 2, rowHeight - 2);
          x += column.width;
          continue;
        }
        const value = valueAt(row, col);
        ctx.fillStyle = themeColors.text;
        ctx.save();
        ctx.beginPath();
        const clipLeft = Math.max(rowNumberWidth + 1, x + 1);
        ctx.rect(clipLeft, y + 1, Math.max(0, x + column.width - 1 - clipLeft), rowHeight - 2);
        ctx.clip();
        drawFindHighlights(value, row, col, x, y, column.width);
        ctx.fillStyle = themeColors.text;
        ctx.fillText(value, x + 8, y + rowHeight / 2);
        if (shouldQuote(value, row, col)) {
          drawQuoteIndicator(x, y, column.width);
        }
        ctx.restore();
      }
      x += column.width;
    }

    ctx.strokeStyle = themeColors.gridLineSoft;
    ctx.beginPath();
    ctx.moveTo(0, y + rowHeight + 0.5);
    ctx.lineTo(width, y + rowHeight + 0.5);
    ctx.stroke();
  }
  ctx.restore();
}

function drawQuoteIndicator(x, y, width) {
  ctx.save();
  ctx.fillStyle = themeColors.quoteMarker;
  ctx.beginPath();
  ctx.moveTo(x + width - 15, y + 1);
  ctx.lineTo(x + width - 2, y + 1);
  ctx.lineTo(x + width - 2, y + 14);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = themeColors.quoteMarkerText;
  ctx.font = "700 9px Inter, system-ui, sans-serif";
  ctx.textBaseline = "top";
  ctx.textAlign = "right";
  ctx.fillText('"', x + width - 4, y + 2);
  ctx.restore();
}

function shouldQuote(value, displayRow = selected.row, visibleCol = selected.col) {
  const mode = quoteModeValue();
  if (suppressesQuote(displayRow, visibleCol)) return false;
  if (mode === "always") return true;
  if (mode === "never") return false;
  if (mode === "manual") return preservesQuote(displayRow, visibleCol);
  return requiresQuote(value) || preservesQuote(displayRow, visibleCol);
}

function preservesQuote(displayRow, visibleCol) {
  const dialect = metadata?.dialect;
  if (!dialect || visibleCol < 0) return false;
  const sourceRow = rowSource.get(displayRow) ?? displayRow + dataStartRow;
  const sourceCol = sourceColFor(visibleCol);
  if (dialect.hasHeader && dialect.quoteHeader && sourceRow === 0) return true;
  if (dialect.quoteBody && isBodySourceRow(sourceRow)) return true;
  if (isSourceColumnQuoted(sourceCol) && isBodySourceRow(sourceRow)) return true;
  if (Array.isArray(dialect.quoteCells)) {
    return dialect.quoteCells.some((cell) => cell.row === sourceRow && cell.col === sourceCol);
  }
  return false;
}

function isBodySourceRow(sourceRow) {
  return !metadata?.dialect?.hasHeader || sourceRow > 0;
}

function isSourceColumnQuoted(sourceCol) {
  return Array.isArray(metadata?.dialect?.quoteColumns) && metadata.dialect.quoteColumns.includes(sourceCol);
}

function suppressesQuote(displayRow, visibleCol) {
  const dialect = metadata?.dialect;
  if (!dialect || visibleCol < 0) return false;
  const sourceRow = rowSource.get(displayRow) ?? displayRow + dataStartRow;
  const sourceCol = sourceColFor(visibleCol);
  if (!Array.isArray(dialect.noQuoteCells)) return false;
  return dialect.noQuoteCells.some((cell) => cell.row === sourceRow && cell.col === sourceCol);
}

function requiresQuote(value) {
  const text = String(value ?? "");
  if (text === "") return false;
  const delimiter = delimiterChar();
  const quote = quoteCharLiteral();
  return (
    text.includes(delimiter) ||
    (quote !== "" && text.includes(quote)) ||
    text.includes("\n") ||
    text.includes("\r") ||
    /^\s/u.test(text)
  );
}

function drawFindHighlights(value, displayRow, visibleCol, x, y, width) {
  const ranges = findRangesForCell(value, displayRow, visibleCol);
  if (!ranges.length) return;
  const active = isActiveFindCell(displayRow, visibleCol);
  ctx.save();
  ctx.fillStyle = active ? themeColors.findActiveHighlight : themeColors.findHighlight;
  for (const range of ranges) {
    const before = String(value ?? "").slice(0, range.start);
    const match = String(value ?? "").slice(range.start, range.end);
    const left = x + 8 + ctx.measureText(before).width;
    const highlightWidth = Math.max(2, ctx.measureText(match).width);
    ctx.fillRect(left - 1, y + 4, highlightWidth + 2, rowHeight - 8);
  }
  ctx.restore();
}

function findRangesForCell(value, displayRow, visibleCol) {
  if (!findState.matches.length || !findState.search) return [];
  const sourceRow = rowSource.get(displayRow) ?? displayRow + dataStartRow;
  const sourceCol = sourceColFor(visibleCol);
  const matches = findState.matches.filter((match) => match.row === sourceRow && match.col === sourceCol);
  if (!matches.length) {
    return [];
  }
  const serverRanges = matches
    .flatMap((match) => normalizeServerFindRanges(value, match));
  if (serverRanges.length) return serverRanges;
  return findTextRanges(String(value ?? ""), findState.search);
}

function normalizeServerFindRanges(value, match) {
  if (!match || typeof match !== "object") return [];
  return rawServerMatchRanges(match)
    .map((range) => normalizeServerFindRange(value, range))
    .filter(Boolean);
}

function rawServerMatchRanges(match) {
  if (!match || typeof match !== "object") return [];
  return Array.isArray(match.ranges) && match.ranges.length
    ? match.ranges
    : [match.range];
}

function normalizeServerFindRange(value, range) {
  if (!range || typeof range !== "object") return null;
  const text = String(value ?? "");
  const start = Number(range.start);
  const end = Number(range.end);
  if (!Number.isInteger(start) || !Number.isInteger(end)) return null;
  if (start < 0 || end <= start || end > text.length) return null;
  return { start, end };
}

function formatServerMatchRanges(match) {
  if (!match || typeof match !== "object") return [];
  return rawServerMatchRanges(match)
    .map((range) => {
      const start = Number(range?.start);
      const end = Number(range?.end);
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start) return "";
      return `${match.row}:${match.col}:${start}-${end}`;
    })
    .filter(Boolean);
}

function isActiveFindCell(displayRow, visibleCol) {
  const match = findState.matches[findState.index];
  if (!match) return false;
  const sourceRow = rowSource.get(displayRow) ?? displayRow + dataStartRow;
  return match.row === sourceRow && match.col === sourceColFor(visibleCol);
}

function findTextRanges(value, search) {
  if (!value) return [];
  if (search.regex) return regexFindRanges(value, search.query, search.caseSensitive);
  if (search.wholeCell) {
    const haystack = search.caseSensitive ? value : value.toLowerCase();
    const needle = search.caseSensitive ? search.query : search.query.toLowerCase();
    return haystack === needle ? [{ start: 0, end: value.length }] : [];
  }
  return substringFindRanges(value, search.query, search.caseSensitive);
}

function substringFindRanges(value, query, caseSensitive) {
  if (!query) return [];
  const haystack = caseSensitive ? value : value.toLowerCase();
  const needle = caseSensitive ? query : query.toLowerCase();
  const ranges = [];
  let start = 0;
  while (start <= haystack.length) {
    const index = haystack.indexOf(needle, start);
    if (index < 0) break;
    ranges.push({ start: index, end: index + needle.length });
    start = index + Math.max(1, needle.length);
    if (ranges.length >= 20) break;
  }
  return ranges;
}

function regexFindRanges(value, query, caseSensitive) {
  try {
    const flags = caseSensitive ? "g" : "gi";
    const regex = new RegExp(query, flags);
    const ranges = [];
    for (const match of value.matchAll(regex)) {
      if (match.index == null) continue;
      const end = match.index + match[0].length;
      if (end === match.index) continue;
      ranges.push({ start: match.index, end });
      if (ranges.length >= 20) break;
    }
    return ranges;
  } catch {
    return [];
  }
}

function drawSelection() {
  if (columns.length === 0 || totalRows === 0) return;
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, headerHeight, canvas.clientWidth, Math.max(0, canvas.clientHeight - headerHeight));
  ctx.clip();

  ctx.fillStyle = themeColors.selectionBg;
  for (const range of activeSelectionRanges()) {
    const firstVisibleRow = Math.max(range.startRow, Math.floor(scrollY / rowHeight));
    const lastVisibleRow = Math.min(
      range.endRow,
      Math.ceil((scrollY + canvas.clientHeight - headerHeight) / rowHeight),
    );
    const visibleColumns = visibleColumnIndexes(range);
    for (let row = firstVisibleRow; row <= lastVisibleRow; row++) {
      for (const col of visibleColumns) {
        const rect = cellRect(row, col);
        if (!rect) continue;
        ctx.fillRect(rect.x + 1, rect.y + 1, rect.width - 2, rect.height - 2);
      }
    }
  }

  const rect = cellRect(selected.row, selected.col);
  if (rect) {
    ctx.strokeStyle = themeColors.accent;
    ctx.lineWidth = 2;
    ctx.strokeRect(rect.x + 1, rect.y + 1, rect.width - 2, rect.height - 2);
    ctx.lineWidth = 1;
  }
  drawFillHandle(normalizedSelection());
  ctx.restore();
}

function drawRowReorderPreview(width, height) {
  const drag = pendingRowReorder;
  if (!drag?.active || sourceRowCount <= 0) return;
  const sourceTop = rowTop(drag.sourceDisplayRow);
  const targetTop = rowTop(drag.targetDisplayRow);
  const insertY = drag.targetDisplayRow > drag.sourceDisplayRow ? targetTop + rowHeight : targetTop;
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, headerHeight, width, Math.max(0, height - headerHeight));
  ctx.clip();
  const sourceY = Math.max(headerHeight, sourceTop);
  const sourceBottom = Math.min(height, sourceTop + rowHeight);
  if (sourceBottom > sourceY) {
    ctx.globalAlpha = 0.18;
    ctx.fillStyle = themeColors.accent;
    ctx.fillRect(0, sourceY, width, sourceBottom - sourceY);
  }
  ctx.globalAlpha = 1;
  ctx.strokeStyle = themeColors.accent;
  ctx.lineWidth = 3;
  const y = Math.max(headerHeight, Math.min(height, insertY)) + 0.5;
  ctx.beginPath();
  ctx.moveTo(0, y);
  ctx.lineTo(width, y);
  ctx.stroke();
  ctx.restore();
}

function drawFillHandle(range) {
  const handle = fillHandleRect(range);
  if (!handle) return;
  ctx.save();
  ctx.fillStyle = themeColors.accent;
  ctx.strokeStyle = themeColors.gridBg;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.rect(handle.x + 0.5, handle.y + 0.5, handle.width, handle.height);
  ctx.fill();
  ctx.stroke();
  ctx.restore();
}

function fillHandleRect(range = normalizedSelection()) {
  if (smartSelectionRanges.length > 0) return null;
  if (!documentId || readOnly || columns.length === 0 || totalRows === 0 || sourceRowCount <= 0) {
    return null;
  }
  if (range.endRow >= sourceRowCount) return null;
  const rect = cellRect(range.endRow, range.endCol);
  if (!rect) return null;
  const size = 8;
  const x = Math.min(rect.x + rect.width - size - 2, canvas.clientWidth - size - 2);
  const y = Math.min(rect.y + rect.height - size - 2, canvas.clientHeight - size - 2);
  if (x + size < rowNumberWidth || y + size < headerHeight) return null;
  return { x, y, width: size, height: size };
}

function fillHandleAt(x, y) {
  const handle = fillHandleRect();
  if (!handle) return false;
  const slop = 4;
  return (
    x >= handle.x - slop &&
    x <= handle.x + handle.width + slop &&
    y >= handle.y - slop &&
    y <= handle.y + handle.height + slop
  );
}

function visibleColumnIndexes(range = normalizedSelection()) {
  const visible = [];
  let x = rowNumberWidth - scrollX;
  for (let col = 0; col < columns.length; col++) {
    const width = columns[col].width;
    if (
      col >= range.startCol &&
      col <= range.endCol &&
      x + width >= rowNumberWidth &&
      x <= canvas.clientWidth
    ) {
      visible.push(col);
    }
    x += width;
  }
  return visible;
}

function cellRect(row, col) {
  if (!columns[col]) return null;
  const y = headerHeight + row * rowHeight - scrollY;
  let x = rowNumberWidth - scrollX;
  for (let i = 0; i < col; i++) x += columns[i].width;
  const width = columns[col]?.width ?? 120;
  if (y + rowHeight < headerHeight || y > canvas.clientHeight) return null;
  if (x + width < rowNumberWidth || x > canvas.clientWidth) return null;
  return { x, y, width, height: rowHeight };
}

function rowTop(row) {
  return headerHeight + row * rowHeight - scrollY;
}

function columnLeft(col) {
  let x = rowNumberWidth - scrollX;
  for (let index = 0; index < col; index++) x += columns[index]?.width ?? 0;
  return x;
}

function columnAt(x) {
  let current = rowNumberWidth - scrollX;
  for (let col = 0; col < columns.length; col++) {
    const width = columns[col].width;
    if (x >= current && x < current + width) return col;
    current += width;
  }
  return -1;
}

function rowAt(y) {
  if (totalRows <= 0) return -1;
  const row = Math.floor((y - headerHeight + scrollY) / rowHeight);
  return Math.max(0, Math.min(totalRows - 1, row));
}

function dataRowAtOrNearest(y) {
  if (sourceRowCount <= 0) return -1;
  const row = Math.floor((y - headerHeight + scrollY) / rowHeight);
  return Math.max(0, Math.min(sourceRowCount - 1, row));
}

function clampColumn(col) {
  return Math.max(0, Math.min(columns.length - 1, col));
}

function isHeaderMenuTarget(x, col) {
  if (!columns[col]) return false;
  const left = columnLeft(col);
  return x >= left + columns[col].width - 28;
}

function isWholeColumnSelected(col) {
  if (!documentId || columns.length === 0 || sourceRowCount <= 0 || smartSelectionRanges.length > 0) return false;
  const range = normalizedSelection();
  return (
    range.startRow === 0 &&
    range.endRow === Math.max(0, sourceRowCount - 1) &&
    range.startCol === col &&
    range.endCol === col
  );
}

function isWholeRowSelected(row) {
  if (!documentId || columns.length === 0 || sourceRowCount <= 0 || row < 0 || row >= sourceRowCount || smartSelectionRanges.length > 0) {
    return false;
  }
  const range = normalizedSelection();
  return (
    range.startRow === row &&
    range.endRow === row &&
    range.startCol === 0 &&
    range.endCol === columns.length - 1
  );
}

function headerResizeColumnAt(x, y) {
  if (y < 0 || y >= headerHeight || x < rowNumberWidth) return -1;
  let left = rowNumberWidth - scrollX;
  const hitSlop = 5;
  for (let col = 0; col < columns.length; col++) {
    const right = left + columns[col].width;
    if (
      Math.abs(x - right) <= hitSlop &&
      right >= rowNumberWidth + hitSlop &&
      right <= canvas.clientWidth + hitSlop
    ) {
      return col;
    }
    left = right;
  }
  return -1;
}

function columnAtOrNearest(x) {
  if (columns.length === 0) return -1;
  const col = columnAt(x);
  if (col >= 0) return col;
  return x < rowNumberWidth ? 0 : columns.length - 1;
}

function startColumnReorder(col, event) {
  if (!columns[col]) return false;
  pendingColumnReorder = {
    sourceVisibleCol: col,
    sourceCol: sourceColFor(col),
    startClientX: event.clientX,
    startClientY: event.clientY,
    targetVisibleCol: col,
    active: false,
  };
  document.body.dataset.columnDragReorder = `pending:${col}`;
  document.body.dataset.columnDragTarget = String(col);
  clearURLHover();
  clearResizeHover();
  clearFillHandleHover();
  syncCanvasHoverChrome();
  return true;
}

function updateColumnReorder(event) {
  if (!pendingColumnReorder) return;
  const drag = pendingColumnReorder;
  const distance = Math.hypot(event.clientX - drag.startClientX, event.clientY - drag.startClientY);
  if (!drag.active && distance < columnReorderDragThreshold) return;
  if (!drag.active) {
    drag.active = true;
    status.textContent = localizedGridStatus("movingColumn", {
      column: localizedGridColumnLabel(columns[drag.sourceVisibleCol], drag.sourceVisibleCol),
    });
  }
  const rect = canvas.getBoundingClientRect();
  const x = event.clientX - rect.left;
  drag.targetVisibleCol = columnAtOrNearest(x);
  document.body.dataset.columnDragReorder = `${drag.sourceVisibleCol}->${drag.targetVisibleCol}:drag`;
  document.body.dataset.columnDragTarget = String(drag.targetVisibleCol);
  syncCanvasHoverChrome();
  draw();
}

async function finishColumnReorder() {
  if (!pendingColumnReorder) return;
  const drag = pendingColumnReorder;
  pendingColumnReorder = null;
  syncCanvasHoverChrome();
  if (!drag.active) {
    document.body.dataset.columnDragReorder = "";
    document.body.dataset.columnDragTarget = "";
    draw();
    return;
  }
  const targetVisibleCol = Math.max(0, Math.min(columns.length - 1, drag.targetVisibleCol));
  if (targetVisibleCol === drag.sourceVisibleCol) {
    document.body.dataset.columnDragReorder = `${drag.sourceVisibleCol}->${targetVisibleCol}:cancel`;
    document.body.dataset.columnDragTarget = String(targetVisibleCol);
    status.textContent = localizedGridStatus("columnMoveCanceled");
    draw();
    return;
  }
  await moveColumnToVisible(drag.sourceVisibleCol, targetVisibleCol, "drag");
}

function startRowReorder(row, event) {
  if (row < 0 || row >= sourceRowCount) return false;
  pendingRowReorder = {
    sourceDisplayRow: row,
    sourceRow: rowSource.get(row) ?? row + dataStartRow,
    startClientX: event.clientX,
    startClientY: event.clientY,
    targetDisplayRow: row,
    active: false,
  };
  document.body.dataset.rowDragReorder = `pending:${row}`;
  document.body.dataset.rowDragTarget = String(row);
  clearURLHover();
  clearResizeHover();
  clearFillHandleHover();
  syncCanvasHoverChrome();
  return true;
}

function updateRowReorder(event) {
  if (!pendingRowReorder) return;
  const drag = pendingRowReorder;
  const distance = Math.hypot(event.clientX - drag.startClientX, event.clientY - drag.startClientY);
  if (!drag.active && distance < rowReorderDragThreshold) return;
  if (!drag.active) {
    drag.active = true;
    status.textContent = localizedGridStatus("movingRow", { row: drag.sourceDisplayRow + 1 });
  }
  const rect = canvas.getBoundingClientRect();
  const y = event.clientY - rect.top;
  drag.targetDisplayRow = dataRowAtOrNearest(y);
  document.body.dataset.rowDragReorder = `${drag.sourceDisplayRow}->${drag.targetDisplayRow}:drag`;
  document.body.dataset.rowDragTarget = String(drag.targetDisplayRow);
  syncCanvasHoverChrome();
  draw();
}

async function finishRowReorder() {
  if (!pendingRowReorder) return;
  const drag = pendingRowReorder;
  pendingRowReorder = null;
  syncCanvasHoverChrome();
  if (!drag.active) {
    document.body.dataset.rowDragReorder = "";
    document.body.dataset.rowDragTarget = "";
    draw();
    return;
  }
  const targetDisplayRow = Math.max(0, Math.min(sourceRowCount - 1, drag.targetDisplayRow));
  if (targetDisplayRow === drag.sourceDisplayRow) {
    document.body.dataset.rowDragReorder = `${drag.sourceDisplayRow}->${targetDisplayRow}:cancel`;
    document.body.dataset.rowDragTarget = String(targetDisplayRow);
    status.textContent = localizedGridStatus("rowMoveCanceled");
    draw();
    return;
  }
  await moveRowToDisplay(drag.sourceDisplayRow, targetDisplayRow, "drag");
}

function selectRowRange(row, extend = false) {
  if (totalRows <= 0 || columns.length === 0) return;
  const clampedRow = Math.max(0, Math.min(totalRows - 1, row));
  if (extend) {
    selectionAnchor = { row: selectionAnchor.row, col: columns.length - 1 };
  } else {
    selectionAnchor = { row: clampedRow, col: columns.length - 1 };
  }
  selected = { row: clampedRow, col: 0 };
}

function selectColumnRange(col, extend = false) {
  if (totalRows <= 0 || columns.length === 0) return;
  const clampedCol = clampColumn(col);
  const lastDataRow = Math.max(0, sourceRowCount - 1);
  if (extend) {
    selectionAnchor = { row: lastDataRow, col: selectionAnchor.col };
  } else {
    selectionAnchor = { row: lastDataRow, col: clampedCol };
  }
  selected = { row: 0, col: clampedCol };
}

function selectAllBodyCells() {
  if (totalRows <= 0 || columns.length === 0) return;
  const lastDataRow = Math.max(0, sourceRowCount - 1);
  selectionAnchor = { row: 0, col: 0 };
  selected = { row: lastDataRow, col: columns.length - 1 };
}

function startColumnResize(col, clientX) {
  if (!columns[col]) return;
  resizingColumn = col;
  resizeStartClientX = clientX;
  resizeStartWidth = columns[col].width;
  hoverResizeColumn = col;
  closeColumnMenu();
  document.body.dataset.resizeColumn = String(col);
  document.body.dataset.columnResize = `${col}:${Math.round(resizeStartWidth)}`;
  syncCanvasHoverChrome();
}

function updateColumnResize(clientX) {
  if (resizingColumn < 0 || !columns[resizingColumn]) return;
  const width = clampColumnWidth(resizeStartWidth + clientX - resizeStartClientX);
  setColumnWidth(resizingColumn, width);
  document.body.dataset.columnResize = `${resizingColumn}:${Math.round(width)}`;
  status.textContent = localizedGridStatus("columnWidth", {
    column: localizedGridColumnLabel(columns[resizingColumn], resizingColumn),
    width: Math.round(width),
  });
  draw();
}

function finishColumnResize() {
  if (resizingColumn < 0 || !columns[resizingColumn]) return;
  const col = resizingColumn;
  const width = columns[col].width;
  resizingColumn = -1;
  hoverResizeColumn = -1;
  document.body.dataset.resizeColumn = "";
  document.body.dataset.columnResize = `${col}:${Math.round(width)}`;
  syncCanvasHoverChrome();
  draw();
  status.textContent = localizedGridStatus("columnWidth", {
    column: localizedGridColumnLabel(columns[col], col),
    width: Math.round(width),
  });
}

function autoFitVisibleColumn(col) {
  const column = columns[col];
  if (!column) return;
  const sourceCol = sourceColFor(col);
  const values = Array.from(rows.values(), (record) => record[sourceCol] ?? "");
  const width = autoFitColumnWidth(column, values);
  setColumnWidth(col, width);
  document.body.dataset.columnResize = `${col}:${Math.round(width)}:fit`;
  draw();
  status.textContent = localizedGridStatus("columnAutoFit", {
    column: localizedGridColumnLabel(column, col),
    width: Math.round(width),
  });
}

function setColumnWidth(col, width) {
  const column = columns[col];
  if (!column) return;
  const nextWidth = clampColumnWidth(width);
  column.width = nextWidth;
  const sourceColumn = allColumns.find((candidate) => candidate.sourceCol === column.sourceCol);
  if (sourceColumn) sourceColumn.width = nextWidth;
}

function clampColumnWidth(width) {
  return Math.max(minColumnWidth, Math.min(maxColumnWidth, Math.round(width)));
}

function updateDragSelection(event) {
  if (!draggingSelection) return;
  const rect = canvas.getBoundingClientRect();
  const x = event.clientX - rect.left;
  const y = event.clientY - rect.top;
  if (dragSelectionMode === "row") {
    selected = { row: rowAt(y), col: 0 };
  } else if (dragSelectionMode === "column") {
    selected = { row: 0, col: columnAtOrNearest(x) };
  } else {
    selected = { row: rowAt(y), col: columnAtOrNearest(x) };
  }
  draw();
}

function startFillDrag() {
  const range = normalizedSelection();
  if (range.endRow >= sourceRowCount) return false;
  draggingFillHandle = true;
  hoverFillHandle = true;
  fillDragSourceRange = { ...range };
  fillDragDirection = "";
  document.body.dataset.fillHandle = selectionSummary(range);
  document.body.dataset.fillDrag = "";
  clearURLHover();
  clearResizeHover();
  syncCanvasHoverChrome();
  return true;
}

function updateFillDrag(event) {
  if (!draggingFillHandle || !fillDragSourceRange) return;
  const rect = canvas.getBoundingClientRect();
  const x = event.clientX - rect.left;
  const y = event.clientY - rect.top;
  const row = Math.max(0, Math.min(sourceRowCount - 1, rowAt(y)));
  const col = columnAtOrNearest(x);
  const next = fillDragSelection(fillDragSourceRange, row, col);
  fillDragDirection = next.direction;
  selectionAnchor = next.anchor;
  selected = next.selected;
  document.body.dataset.fillDrag = next.direction ? `${next.direction}:${selectionSummary(next.range)}` : "";
  draw();
}

function finishFillDrag() {
  if (!draggingFillHandle) return;
  const direction = fillDragDirection;
  draggingFillHandle = false;
  hoverFillHandle = false;
  fillDragSourceRange = null;
  fillDragDirection = "";
  document.body.dataset.fillHandle = "";
  document.body.dataset.fillDrag = "";
  syncCanvasHoverChrome();
  if (direction) {
    autoFillSelection(direction);
    return;
  }
  draw();
}

function fillDragSelection(sourceRange, row, col) {
  const clampedRow = Math.max(0, Math.min(sourceRowCount - 1, row));
  const clampedCol = clampColumn(col);
  const down = clampedRow > sourceRange.endRow ? clampedRow - sourceRange.endRow : 0;
  const up = clampedRow < sourceRange.startRow ? sourceRange.startRow - clampedRow : 0;
  const right = clampedCol > sourceRange.endCol ? clampedCol - sourceRange.endCol : 0;
  const left = clampedCol < sourceRange.startCol ? sourceRange.startCol - clampedCol : 0;
  const vertical = Math.max(down, up);
  const horizontal = Math.max(right, left);
  let direction = "";
  if (vertical > 0 || horizontal > 0) {
    direction = vertical >= horizontal ? (down >= up ? "down" : "up") : (right >= left ? "right" : "left");
  }

  if (direction === "down") {
    const range = { ...sourceRange, endRow: clampedRow };
    return {
      direction,
      range,
      anchor: { row: sourceRange.startRow, col: sourceRange.startCol },
      selected: { row: range.endRow, col: sourceRange.endCol },
    };
  }
  if (direction === "up") {
    const range = { ...sourceRange, startRow: clampedRow };
    return {
      direction,
      range,
      anchor: { row: sourceRange.endRow, col: sourceRange.endCol },
      selected: { row: range.startRow, col: sourceRange.startCol },
    };
  }
  if (direction === "right") {
    const range = { ...sourceRange, endCol: clampedCol };
    return {
      direction,
      range,
      anchor: { row: sourceRange.startRow, col: sourceRange.startCol },
      selected: { row: sourceRange.endRow, col: range.endCol },
    };
  }
  if (direction === "left") {
    const range = { ...sourceRange, startCol: clampedCol };
    return {
      direction,
      range,
      anchor: { row: sourceRange.endRow, col: sourceRange.endCol },
      selected: { row: sourceRange.startRow, col: range.startCol },
    };
  }
  return {
    direction: "",
    range: sourceRange,
    anchor: { row: sourceRange.startRow, col: sourceRange.startCol },
    selected: { row: sourceRange.endRow, col: sourceRange.endCol },
  };
}

function openColumnMenu(col, clientX, clientY) {
  if (!documentId || !columns[col]) return;
  columnMenuColumn = col;
  selected = { row: Math.max(0, Math.min(totalRows - 1, selected.row)), col };
  selectionAnchor = { ...selected };
  columnMenuTitle.textContent = columns[col].name || `Column ${col + 1}`;
  columnSortMode.value = sortKeyForColumn(col, false).mode;
  const selectedValue = valueAt(selected.row, col);
  columnFilterValue.textContent =
    selectedValue === ""
      ? t("column.filterSelected")
      : tf("column.filterValue", { value: truncateMenuValue(selectedValue) });
  columnFilterValue.disabled = selectedValue === "";
  columnTransformApply.disabled = readOnly;
  syncColumnTransformCommand();
  if (columnStableSortToggle) {
    columnStableSortToggle.checked = largeRead ? true : sortStable;
    columnStableSortToggle.disabled = Boolean(largeRead);
  }
  document.body.dataset.columnMenuStableSort = String(sortStable);
  columnShowAll.disabled = hiddenSourceColumns.size === 0;
  renderColumnValuesLoading();
  columnMenu.hidden = false;
  columnMenu.scrollTop = 0;

  const menuRect = columnMenu.getBoundingClientRect();
  const left = Math.min(Math.max(8, clientX), window.innerWidth - menuRect.width - 8);
  const top = Math.min(Math.max(8, clientY), window.innerHeight - menuRect.height - 8);
  columnMenu.style.left = `${left}px`;
  columnMenu.style.top = `${top}px`;
  draw();
  loadColumnMenuValues(col);
}

function closeColumnMenu() {
  stopLargeColumnValues();
  if (columnMenu.hidden) return;
  columnMenu.hidden = true;
  columnMenuColumn = -1;
}

function truncateMenuValue(value) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > 24 ? `${text.slice(0, 23)}...` : text || "(empty)";
}

function renderColumnValuesLoading() {
  columnMenuValues.replaceChildren();
  delete columnMenuValues.dataset.valuesPage;
  const node = document.createElement("div");
  node.className = "column-values-empty";
  node.textContent = t("column.valuesLoading");
  columnMenuValues.append(node);
  columnApplyValues.disabled = true;
  document.body.dataset.columnValuesOrder = "";
}

async function loadColumnMenuValues(col) {
  stopLargeColumnValues();
  largeValuesControls.hidden = !largeRead;
  clampColumnMenu();
  if (largeRead) {
    void startLargeColumnValues(col);
    return;
  }
  if (!documentId || !columns[col]) return;
  const sourceCol = sourceColFor(col);
  try {
    const response = await fetch(`/api/column-values?id=${encodeURIComponent(documentId)}&column=${sourceCol}&limit=12`);
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error ?? "column values failed");
    if (columnMenuColumn !== col || columnMenu.hidden) return;
    document.body.dataset.columnValuesStreamed = String(Boolean(payload.streamed));
    renderColumnMenuValues(payload.values ?? [], payload.totalDistinct ?? 0);
  } catch (error) {
    columnMenuValues.replaceChildren();
    const node = document.createElement("div");
    node.className = "column-values-empty";
    node.textContent = tf("column.valuesFailed", { message: error.message });
    columnMenuValues.append(node);
    columnApplyValues.disabled = true;
    document.body.dataset.columnValuesOrder = "error";
  } finally {
    clampColumnMenu();
  }
}

function renderColumnMenuValues(values, totalDistinct) {
  columnMenuValues.replaceChildren();
  document.body.dataset.columnValuesOrder = values.map((item) => item.blank ? "" : String(item.value ?? "")).join("|");
  if (!values.length) {
    const node = document.createElement("div");
    node.className = "column-values-empty";
    node.textContent = t("column.noValues");
    columnMenuValues.append(node);
    columnApplyValues.disabled = true;
    return;
  }
  const heading = document.createElement("span");
  heading.className = "column-values-heading";
  heading.textContent = totalDistinct > values.length
    ? tf("column.valuesShown", { shown: formatCount(values.length), total: formatCount(totalDistinct) })
    : tf("column.valuesCount", { count: formatCount(totalDistinct) });
  columnMenuValues.append(heading);
  for (const item of values) {
    const label = document.createElement("label");
    label.className = "column-value-option";
    const input = document.createElement("input");
    input.type = "checkbox";
    input.value = item.value ?? "";
    input.dataset.blank = item.blank ? "true" : "false";
    input.addEventListener("change", updateColumnApplyValuesState);
    const text = document.createElement("span");
    text.textContent = `${truncateMenuValue(item.blank ? t("column.blankValue") : item.value)} (${formatCount(item.count)})`;
    label.append(input, text);
    columnMenuValues.append(label);
  }
  updateColumnApplyValuesState();
}

function updateColumnApplyValuesState() {
  if (largeColumnValues) {
    largeValuesAll.indeterminate = largeColumnValues.all && largeColumnValues.selected.size > 0;
    columnApplyValues.disabled = !largeColumnValues.identity || (!largeColumnValues.all && largeColumnValues.selected.size === 0);
    return;
  }
  columnApplyValues.disabled = columnMenuValues.querySelectorAll("input:checked").length === 0;
}

function currentLargeValues(job) {
  return largeColumnValues === job && documentId === job.id && largeRead?.generation === job.generation &&
    largeView?.viewVersion === job.viewVersion && !columnMenu.hidden;
}

async function requestLargeValues(operation, body, signal) {
  const response = await fetch(`/api/values/${operation}`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body), signal, keepalive: operation === "close" });
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error || "column values request failed");
  return payload;
}

function stopLargeColumnValues() {
  const job = largeColumnValues;
  largeColumnValues = null;
  if (!job) return;
  clearTimeout(job.timer);
  job.controller?.abort();
  if (job.identity) void requestLargeValues("close", job.identity).catch(() => {});
}

async function startLargeColumnValues(col) {
  const job = { id: documentId, generation: largeRead.generation, viewVersion: largeView.viewVersion, column: sourceColFor(col),
    selected: new Set(), all: false, query: "", cursor: 0, previous: false, page: null, status: null, timer: 0, request: 0 };
  largeColumnValues = job;
  document.body.dataset.columnValuesState = "starting";
  document.body.dataset.columnValuesColumn = String(job.column);
  document.body.dataset.columnValuesDistinct = "";
  largeValuesQuery.value = "";
  largeValuesQuery.placeholder = t("column.valuesSearch");
  largeValuesQuery.setAttribute("aria-label", t("column.valuesSearch"));
  largeValuesAll.checked = false;
  largeValuesAll.indeterminate = false;
  largeValuesAllLabel.textContent = t("column.valuesAll");
  for (const [button, key] of [[largeValuesCancel, "column.valuesCancel"], [largeValuesPrevious, "column.valuesPrevious"], [largeValuesNext, "column.valuesNext"]]) {
    button.title = t(key);
    button.setAttribute("aria-label", t(key));
    button.disabled = button !== largeValuesCancel;
  }
  largeValuesStatus.textContent = t("column.valuesLoading");
  const previous = largeValueStarts.get(job.id);
  const pending = (async () => {
    await previous?.catch(() => {});
    if (!currentLargeValues(job)) return;
    const started = await requestLargeValues("start", { documentId: job.id, generation: job.generation, column: job.column });
    job.identity = queryIdentity(started);
    if (!currentLargeValues(job) || started.viewVersion !== job.viewVersion) {
      await requestLargeValues("close", job.identity).catch(() => {});
      return;
    }
    job.status = started;
    if (job.cancelRequested) await requestLargeValues("cancel", job.identity);
    await loadLargeValuesPage(job);
  })();
  largeValueStarts.set(job.id, pending);
  try { await pending; }
  catch (error) { if (currentLargeValues(job)) largeValuesStatus.textContent = error.message; }
  finally { if (largeValueStarts.get(job.id) === pending) largeValueStarts.delete(job.id); }
}

async function loadLargeValuesPage(job) {
  if (!currentLargeValues(job) || !job.identity) return;
  clearTimeout(job.timer);
  job.controller?.abort();
  const controller = job.controller = new AbortController();
  const version = ++job.request;
  const cursor = job.cursor, previous = job.previous;
  try {
    const page = await requestLargeValues("page", { ...job.identity, after: cursor, previous, limit: 100, query: job.query }, controller.signal);
    if (!currentLargeValues(job) || job.request !== version || !sameQueryIdentity(job.identity, page.status)) return;
    job.page = page;
    job.status = page.status;
    job.canPrevious = previous ? page.hasMore : cursor > 0;
    job.canNext = previous ? true : page.hasMore;
    renderLargeValuesPage(job);
  } catch (error) {
    if (currentLargeValues(job) && job.request === version && error.name !== "AbortError") largeValuesStatus.textContent = error.message;
  } finally {
    if (currentLargeValues(job) && job.request === version && job.status?.state === "running") {
      job.timer = setTimeout(() => void loadLargeValuesPage(job), 500);
    }
  }
}

function renderLargeValuesPage(job) {
  const page = job.page;
  largeValuesStatus.textContent = page.status.error || tf("column.valuesProgress", {
    count: formatCount(page.distinct) + (page.status.totalFinal ? "" : "+"), rows: formatCount(page.rows), state: t(`column.valuesState.${page.status.state}`),
  });
  largeValuesCancel.disabled = job.cancelRequested || page.status.state !== "running";
  largeValuesPrevious.disabled = !job.canPrevious;
  largeValuesNext.disabled = !job.canNext;
  const signature = page.values.map(item => item.id).join(",");
  if (columnMenuValues.dataset.valuesPage !== signature) {
    columnMenuValues.dataset.valuesPage = signature;
    columnMenuValues.replaceChildren();
    for (const item of page.values) {
      const label = document.createElement("label");
      label.className = "column-value-option";
      const input = document.createElement("input");
      input.type = "checkbox";
      input.value = item.value;
      input.addEventListener("change", () => {
        if (!currentLargeValues(job)) return;
        if (input.checked === job.all) job.selected.delete(item.value);
        else job.selected.add(item.value);
        if (job.selected.size > 10000 || new TextEncoder().encode(JSON.stringify([...job.selected])).length > (240 << 10)) {
          job.selected.delete(item.value);
          input.checked = job.all;
          largeValuesStatus.textContent = t("column.valuesSelectionLimit");
        }
        updateColumnApplyValuesState();
      });
      label.append(input, document.createElement("span"));
      columnMenuValues.append(label);
    }
    if (!page.values.length) {
      const empty = document.createElement("span");
      empty.className = "column-values-empty";
      empty.textContent = t("column.noValues");
      columnMenuValues.append(empty);
    }
  }
  page.values.forEach((item, index) => {
    const label = columnMenuValues.children[index];
    label.querySelector("input").checked = job.all !== job.selected.has(item.value);
    label.querySelector("span").textContent = `${truncateMenuValue(item.blank ? t("column.blankValue") : item.value)} (${formatCount(item.count)}${page.status.totalFinal ? "" : "+"})`;
    label.title = item.blank ? t("column.blankValue") : item.value;
  });
  document.body.dataset.columnValuesStreamed = "true";
  document.body.dataset.columnValuesState = page.status.state;
  document.body.dataset.columnValuesDistinct = String(page.distinct);
  document.body.dataset.columnValuesRows = String(page.rows);
  updateColumnApplyValuesState();
  clampColumnMenu();
}

function clampColumnMenu() {
  if (columnMenu.hidden) return;
  const bounds = columnMenu.getBoundingClientRect();
  columnMenu.style.top = `${Math.max(8, Math.min(bounds.top, window.innerHeight - bounds.height - 8))}px`;
  columnMenu.style.left = `${Math.max(8, Math.min(bounds.left, window.innerWidth - bounds.width - 8))}px`;
}

async function cancelLargeColumnValues() {
  const job = largeColumnValues;
  if (!job) return;
  job.cancelRequested = true;
  largeValuesCancel.disabled = true;
  if (!job.identity) return;
  try {
    await requestLargeValues("cancel", job.identity);
    await loadLargeValuesPage(job);
  } catch (error) { if (currentLargeValues(job)) largeValuesStatus.textContent = error.message; }
}

function commitEditor() {
  if (!editing) return;
  const value = editor.value;
  editing = false;
  editorCompositionActive = false;
  editor.style.display = "none";
  setSelectionValue(value);
  canvas.focus();
}

function openEditor(initialValue = undefined, options = {}) {
  if (!documentId) return;
  if (!ensureEditable("Edit")) return;
  if (aggregateRowAt(selected.row)) {
    status.textContent = t("edit.status.aggregateRowsViewOnly");
    return;
  }
  const rect = cellRect(selected.row, selected.col);
  if (!rect) return;
  editing = true;
  editorCompositionActive = Boolean(options.composition);
  const hasInitialValue = initialValue !== undefined;
  editor.value = hasInitialValue ? String(initialValue ?? "") : valueAt(selected.row, selected.col);
  editor.style.display = "block";
  editor.style.left = `${rect.x}px`;
  editor.style.top = `${rect.y}px`;
  editor.style.width = `${rect.width}px`;
  editor.style.height = `${rect.height}px`;
  editor.focus();
  if (hasInitialValue) {
    const cursor = editor.value.length;
    editor.setSelectionRange(cursor, cursor);
    document.body.dataset.typingEditStart = `${options.source || "typing"}:${selected.row}:${selected.col}:${editor.value}`;
  } else {
    editor.select();
  }
  if (options.composition) {
    document.body.dataset.imeEditStart = `${selected.row}:${selected.col}`;
  }
}

function insertEditorLineBreak() {
  const start = Number.isFinite(editor.selectionStart) ? editor.selectionStart : editor.value.length;
  const end = Number.isFinite(editor.selectionEnd) ? editor.selectionEnd : start;
  editor.value = `${editor.value.slice(0, start)}\n${editor.value.slice(end)}`;
  const cursor = start + 1;
  editor.setSelectionRange(cursor, cursor);
  document.body.dataset.inlineEditorLineBreak = `${selected.row}:${selected.col}:${editor.value.split(/\r\n|\r|\n/).length}`;
}

function setSelectionValue(value) {
  if (!ensureEditable("Edit")) return;
  const range = normalizedSelection();
  if (range.endRow >= sourceRowCount) {
    status.textContent = t("edit.status.aggregateRowsViewOnly");
    return;
  }
  windowGeneration++;
  const edits = [];
  for (let row = range.startRow; row <= range.endRow; row++) {
    const record = rows.get(row) ?? [];
    for (let col = range.startCol; col <= range.endCol; col++) {
      const sourceCol = sourceColFor(col);
      while (record.length <= sourceCol) record.push("");
      record[sourceCol] = value;
      edits.push({ row: rowSource.get(row) ?? row + dataStartRow, col: sourceCol, value });
    }
    rows.set(row, record);
  }
  autoFitColumnsForEdits(edits);
  syncCellValueAfterEdit();
  submitCellEdits(edits, range.startRow, localizedCellStatus("editedCells", { count: formatCount(edits.length) }));
}

function setActiveCellValue(value) {
  if (!ensureEditable("Edit")) return;
  if (!documentId || columns.length === 0) return;
  if (aggregateRowAt(selected.row)) {
    status.textContent = t("edit.status.aggregateRowsViewOnly");
    return;
  }
  windowGeneration++;
  const record = rows.get(selected.row) ?? [];
  const sourceCol = sourceColFor(selected.col);
  while (record.length <= sourceCol) record.push("");
  record[sourceCol] = value;
  rows.set(selected.row, record);
  selectionAnchor = { ...selected };
  cellValueInputDirty = false;
  const edit = { row: rowSource.get(selected.row) ?? selected.row + dataStartRow, col: sourceCol, value };
  autoFitColumnsForEdits([edit]);
  syncCellValueAfterEdit();
  submitCellEdits(
    [edit],
    selected.row,
    t("cell.status.edited"),
  );
}

function ensureEditable(action) {
  if (!readOnly) return true;
  status.textContent = localizedEditStatus("readOnlyBlocked", { action });
  return false;
}

function autoFitColumnsForEdits(edits) {
  if (!autoFitColumnWidthOnEdit || !edits.length || columns.length === 0) return;
  const valuesBySourceCol = new Map();
  for (const edit of edits) {
    if (edit.col == null) continue;
    if (!valuesBySourceCol.has(edit.col)) valuesBySourceCol.set(edit.col, []);
    valuesBySourceCol.get(edit.col).push(edit.value);
  }
  const changed = [];
  for (const [sourceCol, values] of valuesBySourceCol.entries()) {
    const visibleCol = columns.findIndex((column) => column.sourceCol === sourceCol);
    if (visibleCol < 0) continue;
    const column = columns[visibleCol];
    const desiredWidth = autoFitColumnWidth(column, values);
    if (desiredWidth <= column.width) continue;
    const previousWidth = column.width;
    column.width = desiredWidth;
    const sourceColumn = allColumns.find((candidate) => candidate.sourceCol === sourceCol);
    if (sourceColumn) sourceColumn.width = desiredWidth;
    changed.push(`${sourceCol}:${Math.round(previousWidth)}>${Math.round(desiredWidth)}`);
  }
  if (changed.length) {
    document.body.dataset.autoFitColumnWidths = changed.join(",");
  }
}

function autoFitColumnWidth(column, values) {
  const headerWidth = measuredTextWidth(column.name, "600 12px Inter, system-ui, sans-serif") + 38;
  const typeWidth = measuredTextWidth(column.type ?? "string", "600 11px Inter, system-ui, sans-serif") + 16;
  const bodyWidth = Math.max(
    0,
    ...values.map(
      (value) =>
        longestLineWidth(
          value,
          gridBodyFont(),
        ) + 24,
    ),
  );
  return Math.max(
    minColumnWidth,
    Math.min(maxColumnWidth, Math.ceil(Math.max(headerWidth, typeWidth, bodyWidth))),
  );
}

function longestLineWidth(value, font) {
  const lines = String(value ?? "").split(/\r\n|\r|\n/);
  return Math.max(0, ...lines.map((line) => measuredTextWidth(line, font)));
}

function measuredTextWidth(value, font) {
  ctx.save();
  ctx.font = font;
  const width = ctx.measureText(String(value ?? "")).width;
  ctx.restore();
  return width;
}

function syncCellValueAfterEdit() {
  if (!documentId) return;
  cellValueInputKey = selectedCellKey();
  cellValueInputDirty = false;
  syncCellValuePanel();
}

function applyCellValue() {
  if (!cellValueInputDirty) return;
  setActiveCellValue(cellValueInput.value);
}

function submitCellEdits(edits, windowRow, message) {
  if (!edits.length) return;
  dirty = true;
  syncActiveFileEntryState();
  profileData = null;
  draw();
  if (!documentId) return;
  const editedDocumentId = documentId;
  const recoveryTarget = dirtyDraftTarget();
  fetch(edits.length > 1 ? "/api/edit-batch" : "/api/edit", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(
      edits.length > 1
        ? { documentId, edits }
        : { documentId, ...edits[0] },
    ),
  })
    .then(async (response) => {
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error ?? "edit failed");
      scheduleDirtyDraftSave(recoveryTarget);
      if (documentId !== editedDocumentId) return;
      windowGeneration++;
      loadingWindow = false;
      resetRowCache();
      windowStart = 0;
      windowEnd = 0;
      await maybeLoadWindow(windowRow);
      applyEditsToLoadedRows(edits);
      draw();
      if (message) status.textContent = message;
    })
    .catch((error) => {
      if (documentId !== editedDocumentId) return;
      status.textContent = localizedCellStatus("editFailed", { message: error.message });
    });
}

function invalidateEditedSortReplay(edits) {
  if (sortReplayKeys?.some(key => edits.some(edit => edit.col === key.column))) {
    // Edited sort values no longer describe the retained input-view order.
    sortReplayKeys = null;
    renderViewChips();
  }
}

function applyEditsToLoadedRows(edits) {
  invalidateEditedSortReplay(edits);
  for (const edit of edits) {
    const displayRow = displayRowForSourceRow(edit.row);
    if (displayRow < 0) continue;
    const record = rows.get(displayRow);
    if (!record) continue;
    while (record.length <= edit.col) record.push("");
    record[edit.col] = edit.value;
    rows.set(displayRow, record);
  }
}

function displayRowForSourceRow(sourceRow) {
  for (const [displayRow, mappedSourceRow] of rowSource.entries()) {
    if (mappedSourceRow === sourceRow) return displayRow;
  }
  if (!viewMapped) return sourceRow - dataStartRow;
  return -1;
}

function stopLargeReadChecks() {
  largeReadEpoch++;
  if (largeReadTimer) clearTimeout(largeReadTimer);
  largeReadTimer = 0;
  largeReadController?.abort();
  largeReadController = null;
}

function beginDocumentActivation(target = "") {
  closeColumnMenu();
  for (const transfer of pendingFileTransfers.values()) void transfer.close();
  pendingFileTransfers.clear();
  documentActivationTarget = target;
  stopLargeReadChecks();
  largeReadControl = null;
  largeCopyController?.abort();
  largeCopyController = null;
  windowGeneration++;
  windowRequestController?.abort();
  windowRequestController = null;
  loadingWindow = false;
  return ++documentActivationVersion;
}

async function requestDocumentActivation(url, init, version, createsSession = true) {
  try {
    const response = await fetch(url, init);
    const payload = await response.json();
    if (version !== documentActivationVersion) {
      if (createsSession && response.ok && payload.documentId) {
        await fetch("/api/close", { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ documentId: payload.documentId, force: true }) });
      }
      return null;
    }
    if (!response.ok) throw new Error(largeOpenError(payload, "open failed"));
    return payload;
  } catch (error) {
    if (version !== documentActivationVersion) return null;
    startLargeReadChecks();
    throw error;
  }
}

function largeReadRowsLabel(count = sourceRowCount, state = largeRead, view = largeView) {
  if (view?.active && view.generation === state?.generation) {
    return tf(view.totalFinal ? "workbench.rowCount" : "largeView.rowsPartial", { rows: formatCount(count) });
  }
  return tf(state && !state.totalRowsFinal ? "large.rowsPartial" : "workbench.rowCount", { rows: formatCount(count) });
}

function syncLargeViewUI() {
  const pending = largeViews.pending(documentId);
  const candidate = largeViews.sorting(documentId);
  const sorted = Boolean(largeView?.sortKeys?.length);
  const sorting = Boolean(candidate || pending?.kind === "sort" || (sorted && pending?.kind === "filter"));
  const failedRequest = !largeView?.active && !pending && !candidate && Boolean(largeViewError);
  largeViewBar.hidden = !largeRead || (!largeView?.active && !pending && !candidate && !largeViewError);
  document.body.dataset.largeViewState = sorting ? "sorting" : pending ? "starting" : largeView?.active ? largeView.state : "";
  document.body.dataset.largeSortState = candidate?.status.state || (sorting ? "starting" : sorted ? largeView.state : "");
  document.body.dataset.largeSortPhase = candidate?.status.phase || "";
  document.body.dataset.largeViewRows = String(largeView?.rows ?? "");
  document.body.dataset.largeViewFinal = String(Boolean(largeView?.totalFinal));
  document.body.dataset.largeViewVersion = String(largeView?.viewVersion ?? "");
  largeViewTitle.textContent = t(failedRequest ? "largeView.errorTitle" : sorting || sorted ? "view.sort" : "view.filter");
  largeViewBar.setAttribute("aria-label", largeViewTitle.textContent);
  const state = pending ? "starting" : largeView?.state;
  largeViewState.textContent = failedRequest ? t("largeView.requestFailed") : sorting ? t(`largeSort.${pending ? "starting" : candidate?.status.phase || "queued"}`)
    : sorted && state === "ready" ? t("largeSort.ready") : state ? t(`largeView.${state}`) : "";
  largeViewCounts.textContent = candidate ? tf("largeSort.counts", {
    rows: formatCount(candidate.status.rows), scanned: formatCount(candidate.status.processedRows),
  }) : largeView?.active ? tf(sorted ? "largeSort.counts" : "largeView.counts", {
    matches: formatCount(largeView.rows) + (largeView.totalFinal ? "" : "+"),
    rows: formatCount(largeView.rows),
    scanned: formatCount(largeView.processedRows),
  }) : "";
  largeViewProgress.max = Math.max(1, (largeRead?.availableRows || 0) - dataStartRow);
  largeViewProgress.value = candidate?.status.processedRows ?? largeView?.processedRows ?? 0;
  largeViewProgress.hidden = !pending && !candidate && largeView?.state !== "running";
  largeViewProgress.setAttribute("aria-label", largeViewState.textContent);
  cancelLargeViewButton.title = t(sorting ? "largeSort.cancel" : "largeView.cancel");
  cancelLargeViewButton.setAttribute("aria-label", cancelLargeViewButton.title);
  cancelLargeViewButton.disabled = pending ? pending.cancelled : candidate ? Boolean(candidate.cancelRequested)
    : !largeView?.active || largeView.state !== "running";
  largeViewMessage.textContent = largeViewError || largeView?.error || "";
  largeViewMessage.hidden = !largeViewMessage.textContent;
}

function applyLargeViewStatus(job, restoring = false) {
  const next = job.status;
  if (next.documentId === documentId && largeRead?.state === "stale") return;
  const updateEntry = entry => entry?.documentId === next.documentId && entry.largeRead?.generation === next.generation
    ? { ...entry, rowCount: next.rows } : entry;
  openFileTabs = openFileTabs.map(updateEntry);
  activeFileEntry = updateEntry(activeFileEntry);
  renderFileList();
  if (next.documentId !== documentId || next.generation !== largeRead?.generation || largeRead.state === "stale") return;
  const changed = !sameQueryIdentity(largeView, next);
  const previousRows = sourceRowCount;
  largeViewError = job.error || "";
  largeView = { ...next };
  viewMapped = Boolean(next.active);
  sourceRowCount = next.active ? next.rows : Math.max(0, largeRead.availableRows - dataStartRow);
  if (changed) {
    closeColumnMenu();
    largeCopyController?.abort();
    if (!restoring && largeFindJobs.get(documentId)?.search.scope !== "source") {
      stopLargeFindJob(documentId, false);
      invalidateFindState({ keepLargeJob: true });
    }
    clearFindSourcePreview();
    clearSortViewHistory();
    clearSortState();
    sortKeys = (next.sortKeys || []).map(key => ({ ...key }));
    sortReplayKeys = next.replayUnavailable ? null : Array.isArray(next.replayKeys)
      ? next.replayKeys.map(key => ({ ...key })) : sortKeys.length ? null : [];
    sortStable = true;
    sortDescending = Boolean(sortKeys[0]?.descending);
    document.body.dataset.sortStable = "true";
    document.body.dataset.sortKeyCount = String(sortKeys.length);
    if (next.active) setActiveFilter(job.descriptor);
    else clearActiveFilter();
    if (!next.active && !restoring) {
      hiddenSourceColumns = new Set();
      applyHiddenColumns();
      saveHiddenColumnsState();
    }
    if (next.active || !restoring) resetRowCache();
    if (next.active || !restoring) {
      selected = { row: 0, col: Math.max(0, Math.min(columns.length - 1, job.preserveCol)) };
      selectionAnchor = { ...selected };
      setSmartSelectionRanges([]);
      scrollY = 0;
      wheelRemainderY = 0;
      revealSelectedColumn();
    }
    aggregateRows = [];
    document.body.dataset.filterStreamed = String(Boolean(next.active && job.descriptor));
  }
  syncTotalRows();
  syncLargeViewUI();
  draw();
  if (changed || sourceRowCount > previousRows) void maybeLoadWindow(Math.floor(scrollY / rowHeight));
  if (changed && findState.search?.scope === "source" && findState.matches.length) {
    void selectFindMatch(findState.matches[findState.index], findState.search.query);
  }
}

async function applyLargeFilterRequest(body, label, preserveCol, descriptorOptions) {
  if (largeReadControl || largeRead.state === "stale") return false;
  largeViewError = "";
  let descriptor = filterDescriptorFromRequest(body, label, descriptorOptions);
  if (body.queryCell) descriptor.captureOptions = { mode: "contains", column: body.column, caseSensitive: Boolean(body.caseSensitive) };
  const { documentId: id, ...options } = body;
  const resolveDescriptor = body.queryCell ? async (next, signal) => {
    let query;
    try { query = await readFilterLiteral(queryIdentity(next.pendingSort || next), Boolean(next.pendingSort), { signal }); }
    catch (error) { if (error.name === "AbortError") throw error; throw new Error(tf("view.status.conditionReadFailed", { message: error.message })); }
    const { captureOptions, ...display } = descriptor;
    descriptor = { ...display, body: normalizeFilterBody({ ...captureOptions, query }) };
    return descriptor;
  } : undefined;
  const applied = await largeViews.change({ documentId: id, generation: largeRead.generation, options, descriptor, resolveDescriptor, preserveCol });
  if (applied && descriptor?.body) await rememberRecentFilter(descriptor.body, descriptor);
  return applied;
}

function setLargeReadRangeNote(row) {
  largeReadRangeNote = { row, documentId, generation: largeRead?.generation, viewVersion: largeView?.viewVersion, message: largeReadNote };
  refreshLargeReadRangeNote();
}

function refreshLargeReadRangeNote() {
  const note = largeReadRangeNote;
  if (!note) return;
  // A later copy or transport error owns the message independently of row availability.
  if (largeReadNote !== note.message) { largeReadRangeNote = null; return; }
  if (note.documentId !== documentId || note.generation !== largeRead?.generation || note.viewVersion !== largeView?.viewVersion ||
    (Number.isSafeInteger(note.row) && note.row >= 0 && note.row < sourceRowCount)) {
    largeReadNote = "";
    largeReadRangeNote = null;
    return;
  }
  const final = largeView?.active ? largeView.totalFinal : largeRead?.totalRowsFinal;
  note.message = tf(final ? "large.outOfRange" : largeView?.active ? "largeView.pending" : "large.pending", {
    row: formatCount(note.row + 1), rows: formatCount(sourceRowCount),
  });
  largeReadNote = note.message;
}

function syncLargeReadUI() {
  refreshLargeReadRangeNote();
  const workbook = metadata?.workbook;
  const missing = largeRead ? largeRead.missingFormulaCaches || 0 : workbook?.missingFormulaCaches || 0;
  const ambiguous = largeRead ? largeRead.ambiguousNumberFormats || 0 : workbook?.ambiguousNumberFormats || 0;
  const partial = largeRead && !largeRead.totalRowsFinal;
  const notices = [];
  const sheetLabel = workbook?.mergedSheets?.length ? workbook.mergedSheets.map(sheet => sheet.name).join(" / ") : workbook?.selectedSheetName;
  if (workbook && missing) notices.push(tf(partial ? "workbook.missingResultsPartial" : "workbook.missingResults",
    { sheet: sheetLabel, count: formatCount(missing) }));
  if (workbook && ambiguous) notices.push(tf(partial ? "workbook.ambiguousFormatsPartial" : "workbook.ambiguousFormats",
    { sheet: sheetLabel, count: formatCount(ambiguous) }));
  workbookNotice.hidden = !documentId || !workbook || notices.length === 0 || largeRead?.state === "stale";
  workbookNotice.textContent = workbookNotice.hidden ? "" : notices.join(" ");
  largeReadBar.hidden = !largeRead;
  syncCopyEditor();
  document.body.dataset.largeReadState = largeRead?.state || "";
  document.body.dataset.largeReadGeneration = String(largeRead?.generation || "");
  document.body.dataset.largeReadAvailableRows = String(largeRead?.availableRows ?? "");
  document.body.dataset.largeReadTotalFinal = String(Boolean(largeRead?.totalRowsFinal));
  syncLargeViewUI();
  if (!largeRead) return;
  largeReadMode.textContent = t(workbook?.mergedSheets?.length ? "large.mergedMode" : "large.mode");
  largeReadBar.setAttribute("aria-label", largeReadMode.textContent);
  largeReadState.textContent = t(`large.${largeRead.state}`);
  const workBytes = largeRead.phase === "worksheet" ? largeRead.workBytes : largeRead.fileBytes;
  const processedBytes = largeRead.phase === "worksheet" ? largeRead.processedWorkBytes : largeRead.processedBytes;
  largeReadProgress.max = Math.max(1, workBytes);
  largeReadProgress.value = processedBytes;
  largeReadProgress.setAttribute("aria-label", largeReadState.textContent);
  largeReadCounts.textContent = tf(workbook ? "large.worksheetCounts" : "large.counts", {
    done: `${(processedBytes / 1_000_000).toFixed(1)} MB`,
    size: `${(workBytes / 1_000_000).toFixed(1)} MB`,
    rows: formatCount(Math.max(0, largeRead.indexedRows - dataStartRow)),
  });
  for (const [button, key] of [[cancelIndexButton, "large.cancel"], [retryIndexButton, "large.retry"], [largeReadGoButton, "large.go"]]) {
    button.title = t(key);
    button.setAttribute("aria-label", t(key));
  }
  const busy = Boolean(largeReadControl);
  cancelIndexButton.disabled = busy || !["queued", "indexing"].includes(largeRead.state);
  retryIndexButton.disabled = busy || ["queued", "indexing"].includes(largeRead.state);
  largeReadRowLabel.textContent = t("large.row");
  largeReadGoButton.disabled = busy || largeRead.state === "stale";
  largeReadRowInput.disabled = largeReadGoButton.disabled;
  const errorKey = { resource_limit: "large.resourceLimit", format_unsupported: "large.formatError", index_storage: "large.storageError" }[largeRead.errorCode] || "large.indexError";
  const error = largeRead.state === "stale" ? t("large.changed")
    : largeRead.state === "failed" ? t(errorKey) : "";
  largeEncodingButton.hidden = Boolean(metadata?.workbook);
  largeEncodingButton.disabled = busy;
  largeEncodingButton.title = t("large.reopenEncoding");
  largeEncodingButton.setAttribute("aria-label", largeEncodingButton.title);
  const uncertain = !metadata?.workbook && metadata?.encoding?.confidence < 0.9
    ? tf("large.encodingUncertain", { encoding: encodingDisplayLabel() }) : "";
  largeReadMessage.textContent = error || largeReadNote || uncertain;
  largeReadMessage.hidden = !largeReadMessage.textContent;
}

function applyLargeReadStatus(next) {
  if (!largeRead || next.generation !== largeRead.generation) return;
  const previousRows = sourceRowCount;
  largeRead = { ...next };
  readOnly = true;
  if (next.state === "stale") {
    stopLargeFindJob(documentId, false);
    invalidateFindState({ keepLargeJob: true });
    largeViews.forget(documentId, true);
    if (largeView?.active) largeView = { ...largeView, state: "stale", totalFinal: false, error: t("large.changed") };
    stopLargeReadChecks();
    windowGeneration++;
    windowRequestController?.abort();
    windowRequestController = null;
    loadingWindow = false;
    largeCopyController?.abort();
    resetRowCache();
    sourceRowCount = 0;
    externalFileChanged = true;
    selected = { row: 0, col: 0 };
    selectionAnchor = { ...selected };
    setSmartSelectionRanges([]);
    scrollY = 0;
  } else {
    if (!largeView?.active) sourceRowCount = Math.max(sourceRowCount, Math.max(0, next.availableRows - dataStartRow));
    if (next.columns > (metadata?.dialect?.estimatedColumns || 0)) ensureSourceColumnCount(next.columns);
  }
  syncTotalRows();
  openFileTabs = openFileTabs.map(tab => tab.documentId === documentId
    ? { ...tab, largeRead, rowCount: sourceRowCount, readOnly: true } : tab);
  if (activeFileEntry?.documentId === documentId) activeFileEntry = { ...activeFileEntry, largeRead, rowCount: sourceRowCount, readOnly: true };
  syncLargeReadUI();
  renderFileList();
  draw();
  if (sourceRowCount > previousRows) void maybeLoadWindow(Math.floor(scrollY / rowHeight));
}

async function pollLargeRead(epoch = largeReadEpoch) {
  if (!largeRead || largeReadController || largeReadControl || epoch !== largeReadEpoch) return;
  const id = documentId;
  const generation = largeRead.generation;
  const controller = new AbortController();
  largeReadController = controller;
  try {
    const response = await fetch(`/api/index-status?id=${encodeURIComponent(id)}`, { signal: controller.signal });
    const payload = await response.json();
    if (epoch !== largeReadEpoch || id !== documentId || generation !== largeRead?.generation) return;
    if (!response.ok) throw new Error(payload.error ?? "status failed");
    applyLargeReadStatus(payload);
  } catch (error) {
    if (error.name !== "AbortError" && epoch === largeReadEpoch && id === documentId) {
      largeReadNote = tf("large.requestFailed", { message: error.message });
      syncLargeReadUI();
    }
  } finally {
    if (controller === largeReadController) largeReadController = null;
    if (epoch === largeReadEpoch && id === documentId && largeRead && largeRead.state !== "stale") {
      const delay = ["queued", "indexing"].includes(largeRead.state) ? 250 : 1500;
      largeReadTimer = setTimeout(() => { largeReadTimer = 0; void pollLargeRead(epoch); }, delay);
    }
  }
}

function startLargeReadChecks() {
  stopLargeReadChecks();
  if (largeRead) void pollLargeRead();
}

function largeOpenError(payload, fallback) {
  const key = { "large-format-unsupported": "large.formatError", "cache-storage": "large.prepareStorageError" }[payload.code];
  return key ? t(key) : payload.error ?? fallback;
}

async function controlLargeRead(action, parameters = {}) {
  if ((!largeRead && !(action === "worksheet" && parameters.mergeMatchingSheets && metadata?.workbook)) || largeReadControl) return;
  const stoppedFind = stopLargeFindJob(documentId);
  invalidateFindState({ keepLargeJob: true });
  const target = { id: documentId, generation: largeRead?.generation || 0, version: documentActivationVersion };
  largeReadControl = target;
  largeCopyController?.abort();
  stopLargeReadChecks();
  windowGeneration++;
  windowRequestController?.abort();
  windowRequestController = null;
  loadingWindow = false;
  largeReadNote = "";
  syncLargeReadUI();
  syncWorkbookSheetControls();
  try {
    // Generation changes retire the old search; finish its cancellation first.
    await stoppedFind;
    if (target !== largeReadControl || target.id !== documentId || target.version !== documentActivationVersion) return;
    if (action !== "cancel") await fileTransfers.get(target.id)?.retry();
    if (target !== largeReadControl || target.id !== documentId || target.version !== documentActivationVersion) return;
    const endpoint = action === "worksheet" ? "/api/worksheet" : `/api/index-${action}`;
    const response = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ documentId: target.id, generation: target.generation, ...parameters }) });
    const payload = await response.json();
    if (target !== largeReadControl || target.id !== documentId || target.version !== documentActivationVersion) return;
    if (!response.ok) throw new Error(largeOpenError(payload, "index control failed"));
    if (action === "retry" || action === "worksheet" || action === "encoding" || action === "workbook-region") {
      const selection = action === "worksheet" ? { row: 0, col: 0 } : { ...selected };
      metadata = payload.document.metadata;
      largeViews.forget(target.id);
      loadDocument(payload.document, payload.largeRead, payload.largeView);
      selected = { row: Math.min(selection.row, Math.max(0, sourceRowCount - 1)), col: Math.min(selection.col, Math.max(0, columns.length - 1)) };
      selectionAnchor = { ...selected };
      externalFileChanged = false;
      if (action === "worksheet") {
        largeReadRowInput.value = "1";
        scrollX = 0;
        scrollY = 0;
        wheelRemainderY = 0;
      }
      updateFileList(activeFileEntry.name, activeFileEntry.detail, sourceRowCount, { sourceKind: activeFileEntry.sourceKind });
      draw();
    } else {
      applyLargeReadStatus(payload);
    }
    return true;
  } catch (error) {
    if (target.id === documentId && target.version === documentActivationVersion) {
      largeReadNote = tf("large.requestFailed", { message: largeOpenError({ code: error.code, error: error.message }, error.message) });
      if (!largeRead) status.textContent = largeReadNote;
    }
    return false;
  } finally {
    if (target.id === documentId && target.version === documentActivationVersion) {
      largeReadControl = null;
      syncLargeReadUI();
      syncWorkbookSheetControls();
      startLargeReadChecks();
      void maybeLoadWindow(Math.floor(scrollY / rowHeight));
    }
  }
}

function largeReadRangeAvailable(row) {
  if (!largeRead) return true;
  if (largeRead.state === "stale") { largeReadNote = t("large.changed"); syncLargeReadUI(); return false; }
  if (!Number.isSafeInteger(row) || row < 0 || row >= sourceRowCount) {
    setLargeReadRangeNote(row);
    syncLargeReadUI();
    return false;
  }
  return true;
}

async function goToLargeReadRow() {
  const row = Number(largeReadRowInput.value) - 1;
  if (!largeRead || !largeReadRangeAvailable(row)) return;
  largeReadNote = "";
  selected = { row, col: Math.max(0, selected.col) };
  selectionAnchor = { ...selected };
  setSmartSelectionRanges([]);
  scrollRangeIntoView({ startRow: row, startCol: selected.col });
  await maybeLoadWindow(row);
  syncLargeReadUI();
  draw();
  canvas.focus();
}

function ensureWholeDocumentAccess() {
  if (!largeRead) return true;
  status.textContent = t("large.blocked");
  return false;
}

function largeReadCommandBlocked(id) {
  if (id === "view.sort" || id === "view.removeLastSortKey" || id.startsWith("column.sort") || id.startsWith("column.addSort")) {
    return Boolean(largeReadControl) || !["queued", "indexing", "ready"].includes(largeRead?.state);
  }
  if (["view.filter", "view.filterBuilder", "view.clear", "view.editFilterBuilder",
    "view.saveFilter", "view.saveSort", "view.saveCombined", "column.filterBySelectedValue", "column.filterBlanks", "column.filterNonBlanks"].includes(id) || id.startsWith("condition.")) {
    return Boolean(largeReadControl) || largeRead?.state === "stale";
  }
  return id === "file.toggleReadOnly" || id === "file.refresh" || id.startsWith("file.export") ||
    id.startsWith("edit.replace") || id.startsWith("diff.") ||
    id.startsWith("sql.") || id.startsWith("profile.") || id.startsWith("condition.") ||
    (id.startsWith("view.") && !["view.exportSavedSets", "view.importSavedSets"].includes(id)) || id === "row.showAll" ||
    id.startsWith("column.sort") || id.startsWith("column.addSort") || id.startsWith("column.filter") ||
    id.startsWith("edit.copyColumn") || id.startsWith("selection.insert");
}

async function openPath(path, options = {}) {
  const activation = beginDocumentActivation();
  captureActiveOpenFileTabState();
  saveCurrentScrollPosition();
  if (options.showOpeningStatus !== false) {
    status.textContent = tf("file.status.opening", { path });
  }
  let preset = options.preset ?? null;
  const formatOverride = options.formatOverride ?? null;
  const urlLocation = options.location ?? null;
  const displayName = options.displayName || fileNameFromPath(path);
  const remember = options.remember !== false;
  let matchedRule = null;
  if (!preset && options.applyRules !== false) {
    const match = await matchingFormatPresetForPath(path);
    if (match) {
      preset = match.preset;
      matchedRule = match.rule;
      document.body.dataset.formatRulePreview = `${formatRuleTarget(matchedRule.pattern)}:${formatRulePattern(matchedRule.pattern)}`;
    }
  }
  if (activation !== documentActivationVersion) return;
  const body = { path, previewRows: windowSize, indexRows: -1, mergeMatchingSheets };
  if (options.sourceKind) body.sourceKind = options.sourceKind;
  if (options.displayName) body.displayName = options.displayName;
  if (preset) {
    body.delimiter = preset.delimiter;
    body.delimiterName = preset.delimiterName;
    body.hasHeader = Boolean(preset.hasHeader);
    body.headerColumns = normalizeHeaderColumns(preset.headerColumns);
    body.encodingName = preset.encodingName;
    body.lineEnding = normalizeLineEndingName(preset.lineEndingName);
    body.quoteChar = preset.quoteChar || "double";
    body.quoteMode = preset.quoteMode || "minimal";
    body.quoteEscape = normalizeQuoteEscapeValue(preset.quoteEscape);
  }
  applyFormatOverride(body, formatOverride);
  const payload = await requestDocumentActivation("/api/open", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }, activation);
  if (!payload) return;

  documentId = payload.documentId;
  metadata = payload.document.metadata;
  readOnly = Boolean(payload.readOnly);
  externalFileChanged = false;
  clearStructureClipboard();
  loadDocument(payload.document, payload.largeRead, payload.largeView);
  updateFileList(displayName, options.detail || metadata.path, totalRows, {
    remember,
    documentId,
    sourceKind: payload.sourceKind || options.sourceKind || "file",
  });
  updateFormatRulePlaceholder(path);
  if (options.sourceKind) {
    document.body.dataset.openSourceKind = options.sourceKind;
  } else {
    delete document.body.dataset.openSourceKind;
  }
  document.body.dataset.openDisplayName = displayName;
  delete document.body.dataset.newFile;
  draw();
  startFileStatusChecks();
  await checkFileStatus(false);
  if (activation !== documentActivationVersion) return;
  const presetQuoteRulesApplied = preset && !largeRead ? await applyPresetQuoteSettings(preset) : false;
  if (activation !== documentActivationVersion) return;
  const locationApplied = await applyURLLocation(urlLocation);
  if (activation !== documentActivationVersion) return;
  const statusMessages = [];
  if (hasFormatOverride(formatOverride)) {
    statusMessages.push(tf("file.status.appliedUrlFormat", { summary: documentFormatSummary() }));
  }
  if (presetQuoteRulesApplied) {
    statusMessages.push(tf("file.status.appliedPresetQuoteRules", { summary: quoteRulesSummary(formatPresetQuoteSettings(preset)) }));
  }
  if (locationApplied) {
    statusMessages.push(tf("file.status.appliedUrlLocation", { selection: selectionSummary() }));
  }
  if (statusMessages.length) {
    status.textContent = statusMessages.join(" · ");
  } else if (matchedRule) {
    status.textContent = tf("file.status.appliedFormatRule", {
      rule: matchedRule.pattern,
      preset: preset.name || formatPresetName(preset),
    });
  } else if (preset) {
    status.textContent = tf("file.status.appliedFormatPreset", { preset: preset.name || formatPresetName(preset) });
  }
  canvas.focus();
}

function applyFormatOverride(body, override) {
  if (!override) return;
  for (const [key, value] of Object.entries(override)) {
    if (value !== undefined && value !== "") {
      body[key] = value;
    }
  }
}

async function applyPresetQuoteSettings(preset) {
  const settings = formatPresetQuoteSettings(preset);
  const ruleCount = formatPresetQuoteRuleCount(preset);
  if (!documentId || ruleCount === 0) {
    document.body.dataset.formatPresetQuoteRules = ruleCount === 0 ? "none" : "";
    return false;
  }
  const targetDocumentId = documentId;
  const activation = documentActivationVersion;
  const response = await fetch("/api/quote-settings", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ documentId, ...settings }),
  });
  const payload = await response.json();
  if (targetDocumentId !== documentId || activation !== documentActivationVersion) return false;
  if (!response.ok) throw new Error(payload.error ?? "quote settings failed");
  applyMutationPayload(payload, tf("settings.quotes.statusAppliedPreset", { summary: quoteRulesSummary(settings) }));
  document.body.dataset.formatPresetQuoteRules = quoteRulesSignature(settings);
  return true;
}

function hasFormatOverride(override) {
  return Boolean(override && Object.keys(override).length);
}

async function applyURLLocation(location) {
  const range = normalizeURLLocation(location);
  if (!range) return false;
  setSmartSelectionRanges([]);
  selectionAnchor = { row: range.startRow, col: range.startCol };
  selected = { row: range.endRow, col: range.endCol };
  scrollRangeIntoView(range);
  await maybeLoadWindow(selected.row);
  document.body.dataset.urlLocation = selectionSummary();
  draw();
  return true;
}

function normalizeURLLocation(location) {
  if (!location || !documentId || sourceRowCount <= 0 || columns.length === 0) return null;
  const toIndex = (value, fallback) => {
    if (value === "last") return columns.length - 1;
    const parsed = Number.parseInt(String(value ?? ""), 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed - 1 : fallback;
  };
  const startRow = toIndex(location.startRow, 0);
  const startCol = toIndex(location.startCol, 0);
  const endRow = toIndex(location.endRow, startRow);
  const endCol = toIndex(location.endCol, startCol);
  if (largeRead && !largeReadRangeAvailable(Math.max(startRow, endRow))) return null;
  return normalizeRange({
    startRow: Math.max(0, Math.min(startRow, endRow)),
    endRow: Math.min(sourceRowCount - 1, Math.max(startRow, endRow)),
    startCol: Math.max(0, Math.min(startCol, endCol)),
    endCol: Math.min(columns.length - 1, Math.max(startCol, endCol)),
  });
}

function scrollRangeIntoView(range) {
  scrollY = Math.max(0, Math.min(maxVerticalScroll(), range.startRow * rowHeight - rowHeight * 2));
  const widthBeforeColumn = columns
    .slice(0, range.startCol)
    .reduce((sum, column) => sum + column.width, 0);
  const maxX = maxHorizontalScroll();
  scrollX = Math.max(0, Math.min(maxX, widthBeforeColumn));
}

async function uploadAndOpen(file, encodingName = "auto", numberFormatRegion = "raw") {
  const query = new URLSearchParams();
  if (mergeMatchingSheets) query.set("mergeMatchingSheets", "true");
  if (encodingName !== "auto") query.set("encodingName", encodingName);
  if (numberFormatRegion !== "raw") query.set("numberFormatRegion", numberFormatRegion);
  const encodingQuery = query.size ? `?${query}` : "";
  const activation = beginDocumentActivation();
  captureActiveOpenFileTabState();
  saveCurrentScrollPosition();
  status.textContent = tf("file.status.opening", { path: file.name });
  let transfer;
  let payload;
  try {
    if (file.size > 10_000_000) {
      transfer = await createRangeUpload(file, error => {
        if (fileTransfers.get(documentId)?.id === transfer?.id) status.textContent = largeOpenError({ code: error.code, error: error.message }, error.message);
      });
      if (activation !== documentActivationVersion) { await transfer.close(); return; }
      pendingFileTransfers.set(activation, transfer);
      // Source deletion already interrupts server reads. Keep the open response
      // alive so a decoder rejection is not replaced by the upload's abort.
      payload = await requestDocumentActivation(transfer.openURL + encodingQuery, { method: "POST", headers: transfer.openHeaders }, activation);
      if (!payload) { await transfer.close(); return; }
      if (payload.sourceId !== transfer.id) throw new Error("file source identity changed");
      if (transfer.failure) throw transfer.failure;
      fileTransfers.set(payload.documentId, transfer);
    } else {
      const formData = new FormData();
      formData.append("file", file);
      payload = await requestDocumentActivation("/api/upload-open" + encodingQuery, { method: "POST", body: formData }, activation);
    }
  } catch (error) {
    if (payload?.documentId) {
      await fetch("/api/close", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ documentId: payload.documentId, force: true }) }).catch(() => {});
    }
    await transfer?.close();
    // Preserve a failed cache write when retiring its source also rejects open.
    const storageFailure = error.code === "cache-storage" ? error
      : transfer?.failure?.code === "cache-storage" ? transfer.failure : null;
    if (storageFailure) throw new Error(largeOpenError({ code: storageFailure.code, error: storageFailure.message }, storageFailure.message));
    throw error.name === "AbortError" ? transfer?.failure || error : error;
  } finally {
    pendingFileTransfers.delete(activation);
  }
  if (!payload) return;

  documentId = payload.documentId;
  metadata = payload.document.metadata;
  readOnly = Boolean(payload.readOnly);
  externalFileChanged = false;
  clearStructureClipboard();
  loadDocument(payload.document, payload.largeRead, payload.largeView);
  pathInput.value = file.name;
  updateFormatRulePlaceholder(file.name);
  updateFileList(file.name, "temporary upload", totalRows, {
    documentId,
    sourceKind: payload.sourceKind || "upload",
  });
  document.body.dataset.openSourceKind = "upload";
  document.body.dataset.openDisplayName = file.name;
  delete document.body.dataset.stdinUrlBoot;
  delete document.body.dataset.newFile;
  draw();
  startFileStatusChecks();
  await checkFileStatus(false);
  if (activation !== documentActivationVersion) return;
  canvas.focus();
}

async function createNewFile() {
  const activation = beginDocumentActivation();
  captureActiveOpenFileTabState();
  saveCurrentScrollPosition();
  const name = "Untitled.csv";
  status.textContent = t("file.status.creatingNew");
  try {
    const payload = await requestDocumentActivation("/api/new", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, rows: 1, columns: 2 }),
    }, activation);
    if (!payload) return;

    documentId = payload.documentId;
    metadata = payload.document.metadata;
    readOnly = false;
    externalFileChanged = false;
    clearStructureClipboard();
    loadDocument(payload.document);
    pathInput.value = name;
    updateFormatRulePlaceholder(name);
    updateFileList(name, "temporary upload", totalRows, {
      documentId,
      sourceKind: payload.sourceKind || "upload",
    });
    document.body.dataset.openSourceKind = "upload";
    document.body.dataset.openDisplayName = name;
    delete document.body.dataset.stdinUrlBoot;
    document.body.dataset.newFile = `${totalRows}:${columns.length}`;
    draw();
    startFileStatusChecks();
    await checkFileStatus(false);
    if (activation !== documentActivationVersion) return;
    status.textContent = tf("file.status.newReady", { name });
    canvas.focus();
  } catch (error) {
    status.textContent = tf("file.status.newFailed", { message: error.message });
  }
}

function loadDocument(document, indexStatus = null, viewStatus = null) {
  findScopeSelect.value = "view";
  updateFindScopeLabel();
  stopLargeReadChecks();
  largeRead = indexStatus ? { ...indexStatus } : null;
  largeView = null;
  largeViewError = "";
  largeReadControl = null;
  largeReadNote = "";
  if (largeRead) readOnly = true;
  document = { ...document, preview: document.preview || [] };
  syncLargeReadUI();
  windowGeneration++;
  resetRowCache();
  profileData = null;
  lastSQLResult = null;
  sqlInput.value = defaultSQLQuery;
  const sqlPaneSize = applySQLPaneSize(defaultSQLPaneSize, { sync: false });
  window.document.body.dataset.sqlTabState = `${compactSQLQuery(defaultSQLQuery)}:0:pane${sqlPaneSize}`;
  sqlResultSelectionAnchor = null;
  sqlResultSelectionRange = null;
  sqlResultContextTarget = null;
  window.document.body.dataset.sqlResultSelection = "";
  profileColumns.replaceChildren(emptyProfileNode(t("profile.status.initialColumns")));
  profileIssues.replaceChildren(emptyProfileNode(t("profile.status.initialIssues")));
  profileSummary.replaceChildren();
  sqlResult.replaceChildren(emptySQLNode(t("sql.empty.prompt")));
  delete window.document.body.dataset.sqlResultPreview;
  delete window.document.body.dataset.sqlResultOpened;
  dataStartRow = document.metadata.dialect.hasHeader ? 1 : 0;
  viewMapped = false;
  clearSortState();
  clearActiveFilter();
  invalidateFindState({ keepLargeJob: true });
  document.preview.forEach((record, index) => {
    if (index < dataStartRow) return;
    const displayRow = index - dataStartRow;
    rows.set(displayRow, cacheDisplayRecord(record, document.previewTruncated, index));
    rowSource.set(displayRow, index);
  });
  windowStart = 0;
  windowEnd = Math.max(0, document.preview.length - dataStartRow);
  sourceRowCount = Math.max(0, (largeRead?.availableRows ?? (document.rowIndex?.rows || document.preview.length)) - dataStartRow);
  windowAvailableRows = sourceRowCount;
  aggregateRows = [];
  syncTotalRows();
  allColumns = buildColumns(document);
  hiddenSourceColumns = restoreHiddenColumnsState();
  applyHiddenColumns();
  selected = { row: 0, col: 0 };
  selectionAnchor = { row: 0, col: 0 };
  setSmartSelectionRanges([]);
  scrollX = 0;
  scrollY = 0;
  wheelRemainderY = 0;
  restoreScrollPosition();
  setHeaderInSelection(false);
  clearURLHover();
  delimiterDraftDirty = false;
  encodingDraftDirty = false;
  lineEndingDraftDirty = false;
  dirty = false;
  clearSortViewHistory();
  if (largeRead && viewMode !== "grid") setViewMode("grid");
  const viewJob = largeRead && largeViews.restore(viewStatus);
  if (viewJob) applyLargeViewStatus(viewJob, true);
  const searchJob = largeFindJobs.get(documentId);
  if (searchJob && searchJob.generation === largeRead?.generation &&
    (searchJob.search.scope === "source" || !searchJob.identity || searchJob.identity.viewVersion === largeView?.viewVersion)) {
    findState = searchJob.findState;
    commandInput.value = searchJob.input;
    findScopeSelect.value = searchJob.search.scope || "view";
    findCaseSensitive = searchJob.search.caseSensitive;
    findRegex = searchJob.search.regex;
    findWholeCell = searchJob.search.wholeCell;
    findInSelection = searchJob.search.inSelection;
    updateFindOptionButtons();
    if (searchJob.status) applyLargeFindStatus(searchJob, searchJob.status);
    if (findState.matches.length) void selectFindMatch(findState.matches[findState.index], searchJob.search.query);
  } else if (searchJob) stopLargeFindJob(documentId);
  // Command availability can read cells; publish the new coordinates before refreshing it.
  syncSQLResultActions();
}

function applyMutationPayload(payload, message) {
  const session = payload.session;
  if (!session?.document) {
    status.textContent = message;
    return;
  }
  documentId = session.id ?? documentId;
  readOnly = Boolean(session.readOnly);
  const detail = session.originalPath || session.workingPath || session.document.metadata.path;
  const document = {
    ...session.document,
    metadata: { ...session.document.metadata, path: detail },
  };
  metadata = document.metadata;
  const previousCol = selected.col;
  const previousRow = selected.row;
  const previousAnchor = { ...selectionAnchor };
  loadDocument(document);
  dirty = payload.dirty ?? session.dirty ?? true;
  const maxRow = Math.max(0, totalRows - 1);
  const maxCol = Math.max(0, columns.length - 1);
  selected = {
    row: Math.max(0, Math.min(maxRow, previousRow)),
    col: Math.max(0, Math.min(maxCol, previousCol)),
  };
  selectionAnchor = {
    row: Math.max(0, Math.min(maxRow, previousAnchor.row)),
    col: Math.max(0, Math.min(maxCol, previousAnchor.col)),
  };
  updateFileList(session.displayName || fileNameFromPath(detail), detail, totalRows, {
    documentId,
    sourceKind: session.sourceKind,
  });
  draw();
  status.textContent = message;
  if (dirty) scheduleDirtyDraftSave();
}

function selectedSourceRow() {
  return rowSource.get(selected.row) ?? selected.row + dataStartRow;
}

function selectedRowsForStructure() {
  const displayRows = [];
  const sourceRows = [];
  const seen = new Set();
  for (const range of activeSelectionRanges()) {
    if (range.endRow >= sourceRowCount) {
      status.textContent = t("edit.status.aggregateRowsViewOnly");
      return null;
    }
    for (let row = range.startRow; row <= range.endRow; row++) {
      const sourceRow = rowSource.get(row);
      if (viewMapped && sourceRow == null) {
        status.textContent = localizedSelectionStatus("loadFilteredRowsStructure");
        return null;
      }
      const recordRow = sourceRow ?? row + dataStartRow;
      if (seen.has(recordRow)) continue;
      seen.add(recordRow);
      displayRows.push(row);
      sourceRows.push(recordRow);
    }
  }
  return displayRows.length ? { displayRows, sourceRows } : null;
}

function selectedRowPasteAfterTarget() {
  const rowSelection = selectedRowsForStructure();
  if (!rowSelection) return null;
  return Math.max(...rowSelection.sourceRows) + 1;
}

function selectedColumnsForStructure() {
  const sourceCols = [];
  const seen = new Set();
  for (const range of activeSelectionRanges()) {
    for (let col = range.startCol; col <= range.endCol; col++) {
      const sourceCol = sourceColFor(col);
      if (seen.has(sourceCol)) continue;
      seen.add(sourceCol);
      sourceCols.push(sourceCol);
    }
  }
  return sourceCols.length ? sourceCols : null;
}

function selectedColumnPasteRightTarget() {
  const sourceCols = selectedColumnsForStructure();
  if (!sourceCols) return null;
  return Math.min(Math.max(...sourceCols) + 1, Math.max(...allColumns.map((column) => column.sourceCol), -1) + 1);
}

function selectedMatrix() {
  const matrix = [];
  for (const range of activeSelectionRanges()) {
    for (let row = range.startRow; row <= range.endRow; row++) {
      const values = [];
      for (let col = range.startCol; col <= range.endCol; col++) {
        values.push(valueAt(row, col));
      }
      matrix.push(values);
    }
  }
  return matrix;
}

function selectedHeaders() {
  const range = activeSelectionRanges()[0] ?? normalizedSelection();
  const headers = [];
  for (let col = range.startCol; col <= range.endCol; col++) {
    headers.push(columns[col]?.name ?? `Column ${col + 1}`);
  }
  return headers;
}

function selectedCellsForTransform(maxCells = 100_000) {
  const count = selectionCellCount();
  if (count === 0) {
    status.textContent = localizedSelectionStatus("selectAtLeastOne");
    return null;
  }
  if (count > maxCells) {
    status.textContent = localizedSelectionStatus("transformLimit", {
      count: formatCount(count),
      limit: formatCount(maxCells),
    });
    return null;
  }
  const cells = [];
  for (const range of activeSelectionRanges()) {
    if (range.endRow >= sourceRowCount) {
      status.textContent = t("edit.status.aggregateRowsViewOnly");
      return null;
    }
    for (let row = range.startRow; row <= range.endRow; row++) {
      const sourceRow = rowSource.get(row);
      if (viewMapped && sourceRow == null) {
        status.textContent = localizedSelectionStatus("loadFilteredRowsTransform");
        return null;
      }
      const recordRow = sourceRow ?? row + dataStartRow;
      for (let col = range.startCol; col <= range.endCol; col++) {
        cells.push({ row: recordRow, col: sourceColFor(col) });
      }
    }
  }
  return cells;
}

function toggleHeaderInSelection() {
  if (!documentId) return;
  setHeaderInSelection(!includeHeadersInSelection);
  draw();
  status.textContent = includeHeadersInSelection
    ? localizedSelectionStatus("headerIncluded")
    : localizedSelectionStatus("headerExcluded");
}

function setHeaderInSelection(value) {
  includeHeadersInSelection = Boolean(value);
  copyHeadersToggle.checked = includeHeadersInSelection;
  document.body.dataset.headerInSelection = includeHeadersInSelection ? "true" : "false";
}

function setSmartSelectionRanges(ranges) {
  smartSelectionRanges = dedupeRanges(ranges);
  document.body.dataset.smartSelectionRanges = smartSelectionRanges.length ? smartSelectionRanges.map(rangeKey).join(";") : "";
}

function smartSelectionGestureForEvent(event) {
  if (!(event.metaKey || event.ctrlKey)) return "";
  return event.shiftKey ? "subtract" : "add";
}

function startSmartSelectionGesture(action) {
  smartSelectionGesture = action;
  smartSelectionGestureBaseRanges = activeSelectionRanges();
  setSmartSelectionRanges(smartSelectionGestureBaseRanges);
  document.body.dataset.smartSelectionGesture = `${action}:start`;
}

function finishSmartSelectionGesture() {
  if (!smartSelectionGesture) return false;
  const action = smartSelectionGesture;
  const range = normalizedSelection();
  const base = dedupeRanges(smartSelectionGestureBaseRanges);
  smartSelectionGesture = "";
  smartSelectionGestureBaseRanges = [];

  if (action === "subtract") {
    const next = [];
    for (const baseRange of base) next.push(...subtractRange(baseRange, range));
    setSmartSelectionRanges(next);
    focusFirstSmartSelectionCell();
    document.body.dataset.smartSelectionGesture = `subtract:${rangeKey(range)}`;
    draw();
    status.textContent = smartSelectionRanges.length
      ? localizedSelectionStatus("subtractedGesture", { count: formatCount(selectionCellCount()) })
      : localizedSelectionStatus("clearedGesture");
    return true;
  }

  setSmartSelectionRanges([...base, range]);
  document.body.dataset.smartSelectionGesture = `add:${rangeKey(range)}`;
  draw();
  status.textContent = localizedSelectionStatus("addedGesture", { count: formatCount(selectionCellCount()) });
  return true;
}

function addSmartSelectionRange() {
  if (!documentId || columns.length === 0 || totalRows === 0) return;
  setSmartSelectionRanges([...smartSelectionRanges, normalizedSelection()]);
  draw();
  status.textContent = localizedSelectionStatus("addedRange", { count: formatCount(selectionCellCount()) });
}

function subtractSmartSelectionRange() {
  if (!documentId || columns.length === 0 || totalRows === 0) return;
  const cut = normalizedSelection();
  const base = smartSelectionRanges.length ? normalizedSmartSelectionRanges() : [cut];
  const next = [];
  for (const range of base) next.push(...subtractRange(range, cut));
  setSmartSelectionRanges(next);
  focusFirstSmartSelectionCell();
  draw();
  status.textContent = smartSelectionRanges.length
    ? localizedSelectionStatus("subtractedRange", { count: formatCount(selectionCellCount()) })
    : localizedSelectionStatus("rangeCleared");
}

function invertSmartSelection() {
  if (!documentId || columns.length === 0 || totalRows === 0) return;
  let inverted = [{ startRow: 0, endRow: Math.max(0, sourceRowCount - 1), startCol: 0, endCol: columns.length - 1 }];
  for (const cut of activeSelectionRanges()) {
    inverted = inverted.flatMap((range) => subtractRange(range, cut));
  }
  setSmartSelectionRanges(inverted);
  focusFirstSmartSelectionCell();
  draw();
  status.textContent = smartSelectionRanges.length
    ? localizedSelectionStatus("inverted", { count: formatCount(selectionCellCount()) })
    : localizedSelectionStatus("invertedEmpty");
}

function clearSmartSelectionRanges() {
  if (!smartSelectionRanges.length) return false;
  setSmartSelectionRanges([]);
  draw();
  status.textContent = localizedSelectionStatus("extraCleared");
  return true;
}

function focusFirstSmartSelectionCell() {
  const first = smartSelectionRanges[0];
  if (!first) {
    selectionAnchor = { ...selected };
    return;
  }
  selected = { row: first.startRow, col: first.startCol };
  selectionAnchor = { ...selected };
}

function subtractRange(range, cut) {
  const base = normalizeRange(range);
  const eraser = normalizeRange(cut);
  if (!base) return [];
  if (!eraser || !rangesOverlap(base, eraser)) return [base];

  const top = { startRow: base.startRow, endRow: eraser.startRow - 1, startCol: base.startCol, endCol: base.endCol };
  const bottom = { startRow: eraser.endRow + 1, endRow: base.endRow, startCol: base.startCol, endCol: base.endCol };
  const middleStart = Math.max(base.startRow, eraser.startRow);
  const middleEnd = Math.min(base.endRow, eraser.endRow);
  const left = { startRow: middleStart, endRow: middleEnd, startCol: base.startCol, endCol: eraser.startCol - 1 };
  const right = { startRow: middleStart, endRow: middleEnd, startCol: eraser.endCol + 1, endCol: base.endCol };
  return [top, bottom, left, right].map(normalizeRange).filter(Boolean);
}

function rangesOverlap(a, b) {
  return a.startRow <= b.endRow && a.endRow >= b.startRow && a.startCol <= b.endCol && a.endCol >= b.startCol;
}

function rangeContainsRange(container, candidate) {
  if (!container || !candidate) return false;
  return (
    container.startRow <= candidate.startRow &&
    container.endRow >= candidate.endRow &&
    container.startCol <= candidate.startCol &&
    container.endCol >= candidate.endCol
  );
}

function rangeContainsCell(range, row, col) {
  return Boolean(range && row >= range.startRow && row <= range.endRow && col >= range.startCol && col <= range.endCol);
}

async function copyUsingSelectedFormat() {
  const format = copyFormatSelect.value || "tsv";
  setHeaderInSelection(copyHeadersToggle.checked);
  document.body.dataset.copyFormat = `${format}:${includeHeadersInSelection ? "headers" : "body"}`;
  await copySelection(format, { includeHeaders: includeHeadersInSelection });
}

function largeCopyAllowed(ranges) {
  if (!largeRead) return true;
  const rowCount = ranges.reduce((sum, range) => sum + range.endRow - range.startRow + 1, 0);
  const cells = ranges.reduce((sum, range) => sum + (range.endRow - range.startRow + 1) * (range.endCol - range.startCol + 1), 0);
  let message = "";
  if (rowCount > 4096 || cells > 5000) message = t("large.copyLimit");
  else if (largeRead.state === "stale") message = t("large.changed");
  else if (ranges.some(range => range.endRow >= sourceRowCount)) message = t("large.copyUnloaded");
  if (!message) return true;
  largeReadNote = message;
  status.textContent = message;
  syncLargeReadUI();
  return false;
}

async function largeCopyMatrix(ranges, header = false) {
  if (!largeCopyAllowed(ranges)) return null;
  const id = documentId;
  const generation = largeRead.generation;
  const activation = documentActivationVersion;
  let view = largeView;
  const selection = selectionSummary();
  largeCopyController?.abort();
  const controller = new AbortController();
  largeCopyController = controller;
  const current = () => id === documentId && generation === largeRead?.generation && activation === documentActivationVersion &&
    (sameQueryIdentity(view, largeView) || (!largeView && !view?.active)) && selection === selectionSummary() &&
    largeCopyController === controller && !controller.signal.aborted;
  const matrix = [];
  let bytes = 0;
  try {
    if (!view) {
      const response = await fetch(`/api/view?id=${encodeURIComponent(id)}&generation=${generation}`, { signal: controller.signal });
      const payload = await response.json();
      if (!current()) return null;
      if (!response.ok || payload.documentId !== id || payload.generation !== generation || payload.active) {
        throw new Error(payload.error || t("large.copyUnloaded"));
      }
      view = payload;
    }
    for (const range of ranges) {
      const selectedColumns = columns.slice(range.startCol, range.endCol + 1).map(column => column.sourceCol);
      for (let row = range.startRow; row <= range.endRow;) {
        const count = Math.min(windowSize, range.endRow - row + 1);
        const response = await fetch("/api/copy/window", { method: "POST", headers: { "Content-Type": "application/json" }, signal: controller.signal,
          body: JSON.stringify({ ...queryIdentity(view), start: row, count, columns: selectedColumns, header, maxBytes: (1 << 20) - bytes }) });
        const payload = await response.json();
        if (!current()) return null;
        if (!response.ok || !sameQueryIdentity(view, payload.status) || payload.pending || payload.rows?.length !== count ||
            payload.columns?.length !== selectedColumns.length || payload.columns.some((column, i) => column !== selectedColumns[i])) {
          if (payload.code === "source-stale") applyLargeReadStatus({ ...largeRead, state: "stale", availableRows: 0, totalRowsFinal: false });
          throw new Error(payload.code === "copy-limit" ? t("large.copyLimit") : payload.error || t("large.copyUnloaded"));
        }
        for (const values of payload.rows) {
          if (values.length !== selectedColumns.length || values.some(value => typeof value !== "string")) throw new Error(t("large.copyUnloaded"));
          for (const value of values) bytes += new TextEncoder().encode(value).length;
          if (bytes > 1 << 20) throw new Error(t("large.copyLimit"));
          matrix.push(values);
          row++;
        }
      }
    }
    return current() ? matrix : null;
  } catch (error) {
    if (current() && error.name !== "AbortError") {
      largeReadNote = error.message;
      syncLargeReadUI();
    }
    return null;
  } finally {
    if (largeCopyController === controller) largeCopyController = null;
  }
}

async function copySelection(format = "tsv", options = {}) {
  if (!documentId) return;
  if (largeRead) return copyLargeSelection(format, options);
  const matrix = selectedMatrix();
  const includeHeaders = options.includeHeaders ?? includeHeadersInSelection;
  const copyMatrix = includeHeaders
    ? [options.headers || selectedHeaders(), ...matrix]
    : matrix;
  const text = formatMatrix(copyMatrix, format);
  if (!text) {
    status.textContent = localizedCopyStatus("noCells");
    return;
  }
  const html = tabularClipboardHTML(copyMatrix, format);
  window.__opencsvLastCopiedText = text;
  window.__opencsvLastCopiedHTML = html;
  document.body.dataset.copyPreview = text.slice(0, 500);
  document.body.dataset.copyHTMLPreview = html.slice(0, 500);
  try {
    await writeClipboardText(text, { html });
    const headerLabel = includeHeaders ? localizedCopyStatus("withHeaders") : "";
    status.textContent = localizedCopyStatus("copiedSelection", {
      cells: localizedCopyCellUnit(matrix.reduce((count, row) => count + row.length, 0)),
      headers: headerLabel,
      format: format.toUpperCase(),
    });
  } catch (error) {
    status.textContent = localizedCopyStatus("failed", { message: error.message });
  }
}

async function copyLargeSelection(format, options) {
  const ranges = (options.ranges || activeSelectionRanges()).map(range => ({ ...range }));
  if (!largeCopyAllowed(ranges)) return;
  const version = ++largeClipboardVersion;
  const id = documentId, generation = largeRead.generation, activation = documentActivationVersion;
  const view = largeView, selection = selectionSummary();
  const includeHeaders = options.includeHeaders ?? includeHeadersInSelection;
  let headers = includeHeaders ? [...(options.headers || selectedHeaders())] : [];
  const current = () => version === largeClipboardVersion && id === documentId && generation === largeRead?.generation &&
    largeRead?.state !== "stale" && activation === documentActivationVersion && selection === selectionSummary() &&
    (sameQueryIdentity(view, largeView) || (!view && !largeView));
  const cancelled = () => new DOMException("Copy selection changed", "AbortError");
  const prepared = (async () => {
    if (includeHeaders && metadata?.dialect?.hasHeader && columns.some(column => column.nameTruncated)) {
      const headerRows = await largeCopyMatrix(ranges.slice(0, 1).map(range => ({ ...range, startRow: 0, endRow: 0 })), true);
      if (!headerRows || !current()) throw cancelled();
      headers = headerRows.flat();
    }
    const matrix = await largeCopyMatrix(ranges);
    if (!matrix || !current()) throw cancelled();
    const copyMatrix = includeHeaders ? [headers, ...matrix] : matrix;
    const text = formatMatrix(copyMatrix, format);
    if (new TextEncoder().encode(text).length > 1 << 20) {
      largeReadNote = t("large.copyLimit");
      syncLargeReadUI();
      throw cancelled();
    }
    if (!text) {
      status.textContent = localizedCopyStatus("noCells");
      throw cancelled();
    }
    return { text, html: tabularClipboardHTML(copyMatrix, format), cells: matrix.reduce((count, row) => count + row.length, 0) };
  })();
  // A browser may reject write() without consuming either representation promise.
  void prepared.catch(() => {});
  try {
    if (navigator.clipboard?.write && typeof ClipboardItem !== "undefined") {
      const representation = (type, key) => {
        const data = prepared.then(payload => {
          if (!current()) throw cancelled();
          return new Blob([payload[key]], { type });
        });
        void data.catch(() => {});
        return data;
      };
      const types = { "text/plain": representation("text/plain", "text") };
      if (["tsv", "csv", "raw"].includes(format)) types["text/html"] = representation("text/html", "html");
      // Start the write inside the user gesture, before waiting for full values.
      // Rejecting the data promises must never substitute a cached display prefix.
      await navigator.clipboard.write([new ClipboardItem(types)]);
      if (current()) document.body.dataset.clipboardFlavors = Object.keys(types).sort().join(",");
    } else {
      const payload = await prepared;
      if (!current()) throw cancelled();
      await writeClipboardText(payload.text, { html: payload.html, isCurrent: current });
    }
    const payload = await prepared;
    if (!current()) return;
    window.__opencsvLastCopiedText = payload.text;
    window.__opencsvLastCopiedHTML = payload.html;
    document.body.dataset.copyPreview = payload.text.slice(0, 500);
    document.body.dataset.copyHTMLPreview = payload.html.slice(0, 500);
    status.textContent = localizedCopyStatus("copiedSelection", {
      cells: localizedCopyCellUnit(payload.cells),
      headers: includeHeaders ? localizedCopyStatus("withHeaders") : "",
      format: format.toUpperCase(),
    });
  } catch (error) {
    if (current()) {
      largeCopyController?.abort();
      if (error.name !== "AbortError") status.textContent = localizedCopyStatus("failed", { message: error.message });
    }
  }
}

async function copyActiveRow(options = {}) {
  if (!documentId) return;
  const format = normalizeCopyFormat(options.format || "tsv");
  if (largeRead) {
    const ranges = activeSelectionRanges().map(range => ({ ...range, startCol: 0, endCol: columns.length - 1 }));
    await copySelection(format, { includeHeaders: Boolean(options.includeHeaders), headers: columns.map(column => column.name), ranges });
    return;
  }
  if (selected.row >= sourceRowCount) {
    await copySelection(format, { includeHeaders: Boolean(options.includeHeaders) });
    return;
  }
  const includeHeaders = Boolean(options.includeHeaders);
  const rowSelection = selectedRowsForStructure();
  if (!rowSelection) return;
  const rowCount = rowSelection.sourceRows.length;
  const copied = await copyExportViewSlice({
    label: localizedCopySliceLabel("row", rowCount, includeHeaders),
    body: {
      documentId,
      rows: rowSelection.displayRows,
      columns: columns.map((column) => column.sourceCol),
      format,
      includeHeaders,
    },
    cellCount: columns.length * rowCount,
    format,
    onCopyReady: () => {
      if (!includeHeaders && format === "tsv") setStructureClipboard("row", rowSelection.sourceRows, false);
    },
  });
  if (!copied && !includeHeaders && format === "tsv") clearStructureClipboard();
}

async function copyActiveColumn(options = {}) {
  if (!ensureWholeDocumentAccess()) return;
  if (!documentId || !columns[selected.col]) return;
  const format = normalizeCopyFormat(options.format || "tsv");
  const includeHeaders = Boolean(options.includeHeaders);
  const sourceCols = selectedColumnsForStructure();
  if (!sourceCols) return;
  const colCount = sourceCols.length;
  const copied = await copyExportViewSlice({
    label: localizedCopySliceLabel("column", colCount, includeHeaders),
    body: {
      documentId,
      columns: sourceCols,
      format,
      includeHeaders,
    },
    cellCount: sourceRowCount * colCount,
    format,
    onCopyReady: () => {
      if (!includeHeaders && format === "tsv") setStructureClipboard("column", sourceCols, false);
    },
  });
  if (!copied && !includeHeaders && format === "tsv") clearStructureClipboard();
}

function normalizeCopyFormat(format) {
  return ["csv", "tsv", "markdown", "json", "html", "sql", "latex", "raw"].includes(format) ? format : "tsv";
}

function copyFormatLabel(format) {
  return {
    csv: "CSV",
    tsv: "TSV",
    markdown: "Markdown",
    json: "JSON",
    html: "HTML",
    sql: "SQL",
    latex: "LaTeX",
    raw: "Raw",
  }[normalizeCopyFormat(format)];
}

function tabularClipboardHTML(matrix, format) {
  return ["csv", "tsv", "raw"].includes(normalizeCopyFormat(format)) ? matrixToHTML(matrix) : "";
}

async function copyExportViewSlice({ label, body, cellCount, format = "tsv", onCopyReady = null }) {
  format = normalizeCopyFormat(format);
  const response = await fetch("/api/export-view", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const blob = await response.blob();
  const text = await blob.text();
  if (!response.ok) {
    status.textContent = localizedCopyStatus("sliceFailed", { label, message: errorFromResponseText(text) });
    return false;
  }
  if (!text) {
    status.textContent = localizedCopyStatus("noSliceData", { label });
    return false;
  }
  window.__opencsvLastCopiedText = text;
  document.body.dataset.copyPreview = text.slice(0, 500);
  document.body.dataset.copySlice = label;
  if (onCopyReady) onCopyReady(text);
  try {
    await writeClipboardText(text);
    const rows = Number(response.headers.get("X-Opencsv-Rows") || 0);
    const cols = Number(response.headers.get("X-Opencsv-Columns") || 0);
    const shape = localizedCopyShape(rows, cols, cellCount);
    status.textContent = localizedCopyStatus("copiedSlice", { label, shape, format: copyFormatLabel(format) });
  } catch (error) {
    status.textContent = localizedCopyStatus("sliceFailed", { label, message: error.message });
  }
  return true;
}

async function exportCurrentView(format = "") {
  if (!ensureWholeDocumentAccess()) return;
  if (!documentId) return;
  format = format || exportFormatSelect?.value || "csv";
  document.body.dataset.exportFormat = format;
  const visibleColumns = columns.map((column) => column.sourceCol);
  const response = await fetch("/api/export-view", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ documentId, columns: visibleColumns, format }),
  });
  const blob = await response.blob();
  if (!response.ok) {
    status.textContent = localizedExportStatus("failed", { message: errorFromResponseText(await blob.text()) });
    return;
  }

  const filename =
    filenameFromDisposition(response.headers.get("Content-Disposition")) ||
    response.headers.get("X-Opencsv-Filename") ||
    "opencsv.view.csv";
  const contentType = response.headers.get("Content-Type") || "text/csv;charset=utf-8";
  if (format === "xlsx") {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const signature = Array.from(bytes.slice(0, 2)).map((byte) => String.fromCharCode(byte)).join("");
    window.__opencsvLastExportedBytes = bytes.length;
    document.body.dataset.exportPreview = `${signature}:${bytes.length}`;
    triggerDownloadBlob(new Blob([bytes], { type: contentType }), filename);
  } else {
    const text = await blob.text();
    window.__opencsvLastExportedText = text;
    document.body.dataset.exportPreview = text.slice(0, 500);
    triggerDownloadBlob(blob, filename);
  }
  const rows = Number(response.headers.get("X-Opencsv-Rows") || 0);
  const cols = Number(response.headers.get("X-Opencsv-Columns") || visibleColumns.length);
  status.textContent = localizedExportStatus("exported", {
    rows: localizedEditUnit("row", rows),
    columns: localizedEditUnit("column", cols),
    filename,
  });
}

async function copyCurrentSQLResult() {
  return copySQLResult(sqlResultFormatSelect?.value || "csv");
}

async function copySQLResult(format = "csv") {
  format = normalizeSQLResultFormat(format);
  const selectedMatrix = sqlSelectedResultMatrix(lastSQLResult);
  const matrix = selectedMatrix ?? sqlResultMatrix(lastSQLResult);
  if (!matrix.length) {
    status.textContent = t("sql.status.runBeforeCopy");
    return;
  }
  return copySQLMatrix(matrix, selectedMatrix ? t("sql.label.selection") : t("sql.label.result"), {
    format,
    bodyRows: selectedMatrix ? matrix.length : Math.max(0, matrix.length - 1),
  });
}

async function copySQLSelection(format = "csv") {
  const matrix = sqlSelectedResultMatrix(lastSQLResult) ?? [];
  return copySQLMatrix(matrix, t("sql.label.selection"), { format });
}

async function copySQLFullResult(format = "csv") {
  const matrix = sqlResultMatrix(lastSQLResult);
  return copySQLMatrix(matrix, t("sql.label.result"), {
    format,
    bodyRows: Math.max(0, matrix.length - 1),
  });
}

async function copySQLContextCell() {
  const target = sqlResultTargetForCommand();
  if (!target) {
    status.textContent = t("sql.status.selectCell");
    return false;
  }
  return copySQLMatrix(sqlResultCellMatrix(target.row, target.col), t("sql.label.cell"));
}

async function copySQLContextRow(includeHeaders = false) {
  const target = sqlResultTargetForCommand();
  if (!target) {
    status.textContent = t("sql.status.selectRow");
    return false;
  }
  return copySQLMatrix(
    sqlResultRowMatrix(target.row, includeHeaders),
    includeHeaders ? t("sql.label.rowWithHeaders") : t("sql.label.row"),
    includeHeaders ? { bodyRows: 1 } : {},
  );
}

async function copySQLContextColumn(includeHeader = false) {
  const target = sqlResultTargetForCommand();
  if (!target) {
    status.textContent = t("sql.status.selectColumn");
    return false;
  }
  return copySQLMatrix(
    sqlResultColumnMatrix(target.col, includeHeader),
    includeHeader ? t("sql.label.columnWithHeader") : t("sql.label.column"),
    includeHeader ? { bodyRows: lastSQLResult?.rows?.length ?? 0 } : {},
  );
}

async function copySQLMatrix(matrix, label, options = {}) {
  if (!matrix.length) {
    status.textContent = tf("sql.status.noCopy", { label });
    return false;
  }
  const format = normalizeSQLResultFormat(options.format || "csv");
  const text = formatMatrix(matrix, format);
  const formatLabel = sqlResultFormatLabel(format);
  window.__opencsvLastSQLResultText = text;
  document.body.dataset.sqlResultPreview = text.slice(0, 500);
  document.body.dataset.sqlResultCopy = `${label}:${format}`;
  document.body.dataset.sqlResultFormat = format;
  try {
    await writeClipboardText(text);
    const rows = options.bodyRows ?? matrix.length;
    status.textContent = tf("sql.status.copied", {
      label,
      rows: formatCount(rows),
      cols: formatCount(matrix[0]?.length ?? 0),
      format: formatLabel,
    });
    return true;
  } catch (error) {
    status.textContent = tf("sql.status.copyFailed", { label, message: error.message });
    return false;
  }
}

async function exportCurrentSQLResult() {
  return exportSQLResult(sqlResultFormatSelect?.value || "csv");
}

async function exportSQLResult(format = "csv") {
  format = normalizeSQLResultFormat(format);
  const matrix = sqlResultMatrix(lastSQLResult);
  if (!matrix.length) {
    status.textContent = t("sql.status.runBeforeExport");
    return;
  }
  const text = formatMatrix(matrix, format);
  const filename = sqlResultFilename(format);
  window.__opencsvLastSQLResultText = text;
  document.body.dataset.sqlResultPreview = text.slice(0, 500);
  document.body.dataset.sqlResultFormat = format;
  triggerDownload(text, filename, sqlResultFormatContentTypes[format] || "text/plain;charset=utf-8");
  status.textContent = tf("sql.status.exported", {
    format: sqlResultFormatLabel(format),
    rows: formatCount(Math.max(0, matrix.length - 1)),
    cols: formatCount(matrix[0]?.length ?? 0),
    filename,
  });
}

async function openSQLResultAsDocument() {
  const result = lastSQLResult;
  const columns = sqlResultColumns(result).map((column, index) => String(column || `Column ${index + 1}`));
  if (!result || !columns.length) {
    status.textContent = t("sql.status.runBeforeOpen");
    return;
  }
  const rows = (result.rows ?? []).map((row) =>
    columns.map((_, index) => {
      const value = row?.[index] ?? "";
      return typeof value === "string" ? value : String(value);
    }),
  );
  const name = sqlResultFilename("csv");
  const bodyRows = rows.length;
  const colCount = columns.length;
  const activation = beginDocumentActivation();
  captureActiveOpenFileTabState();
  saveCurrentScrollPosition();
  status.textContent = t("sql.status.openingResult");
  try {
    const payload = await requestDocumentActivation("/api/sql-result/open", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, columns, rows }),
    }, activation);
    if (!payload) return;

    documentId = payload.documentId;
    metadata = payload.document.metadata;
    readOnly = false;
    externalFileChanged = false;
    clearStructureClipboard();
    loadDocument(payload.document);
    const displayName = payload.displayName || name;
    const sourceKind = payload.sourceKind || "sql-result";
    pathInput.value = displayName;
    updateFormatRulePlaceholder(displayName);
    updateFileList(displayName, "temporary upload", totalRows, {
      documentId,
      sourceKind,
    });
    document.body.dataset.openSourceKind = sourceKind;
    document.body.dataset.openDisplayName = displayName;
    document.body.dataset.sqlResultOpened = `${bodyRows}:${colCount}:${displayName}`;
    delete document.body.dataset.stdinUrlBoot;
    delete document.body.dataset.newFile;
    setViewMode("grid");
    draw();
    startFileStatusChecks();
    await checkFileStatus(false);
    if (activation !== documentActivationVersion) return;
    status.textContent = tf("sql.status.openedResult", {
      name: displayName,
      rows: formatCount(bodyRows),
      cols: formatCount(colCount),
    });
    canvas.focus();
  } catch (error) {
    status.textContent = tf("sql.status.openResultFailed", { message: error.message });
  }
}

function sqlResultMatrix(result) {
  const sqlColumns = sqlResultColumns(result);
  if (!result || (!sqlColumns.length && !result.rows?.length)) return [];
  const rows = (result.rows ?? []).map((row) => {
    const next = Array.from(row ?? []);
    while (next.length < sqlColumns.length) next.push("");
    return next;
  });
  return [sqlColumns, ...rows];
}

function sqlSelectedResultMatrix(result) {
  const range = normalizedSQLResultSelection();
  if (!result || !range) return null;
  const resultRows = result.rows ?? [];
  const matrix = [];
  for (let row = range.startRow; row <= range.endRow; row++) {
    const source = resultRows[row] ?? [];
    const output = [];
    for (let col = range.startCol; col <= range.endCol; col++) {
      output.push(source[col] ?? "");
    }
    matrix.push(output);
  }
  return matrix.length ? matrix : null;
}

function sqlResultCellMatrix(row, col) {
  const rows = lastSQLResult?.rows ?? [];
  if (row < 0 || col < 0 || row >= rows.length) return [];
  return [[rows[row]?.[col] ?? ""]];
}

function sqlResultRowMatrix(row, includeHeaders = false) {
  const resultColumns = sqlResultColumns(lastSQLResult);
  const rows = lastSQLResult?.rows ?? [];
  if (row < 0 || row >= rows.length) return [];
  const output = [];
  if (includeHeaders) output.push(resultColumns);
  output.push(resultColumns.map((_, col) => rows[row]?.[col] ?? ""));
  return output;
}

function sqlResultColumnMatrix(col, includeHeader = false) {
  const resultColumns = sqlResultColumns(lastSQLResult);
  const rows = lastSQLResult?.rows ?? [];
  if (col < 0 || col >= resultColumns.length) return [];
  const output = [];
  if (includeHeader) output.push([resultColumns[col]]);
  for (const row of rows) {
    output.push([row?.[col] ?? ""]);
  }
  return output;
}

function sqlResultColumns(result) {
  if (!result) return [];
  const columns = Array.isArray(result.columns) ? result.columns : [];
  if (columns.length) return columns.map((column, index) => column || `Column ${index + 1}`);
  const width = Math.max(0, ...(result.rows ?? []).map((row) => row?.length ?? 0));
  return Array.from({ length: width }, (_, index) => `Column ${index + 1}`);
}

function normalizeSQLResultFormat(format) {
  return sqlResultFormats.includes(format) ? format : "csv";
}

function sqlResultFormatLabel(format) {
  return sqlResultFormatLabels[normalizeSQLResultFormat(format)] || "CSV";
}

function sqlResultFormatCommandSuffix(format) {
  switch (normalizeSQLResultFormat(format)) {
    case "tsv":
      return "Tsv";
    case "markdown":
      return "Markdown";
    case "json":
      return "Json";
    case "html":
      return "Html";
    case "sql":
      return "Sql";
    case "latex":
      return "Latex";
    case "raw":
      return "Raw";
    default:
      return "Csv";
  }
}

function sqlResultFilename(format = "csv") {
  format = normalizeSQLResultFormat(format);
  const name = activeFileEntry?.name || fileNameFromPath(metadata?.path ?? "") || "opencsv";
  const base = name.replace(/\.[^.]+$/, "") || "opencsv";
  const extension = sqlResultFormatExtensions[format] || "txt";
  return `${base}.sql-result.${extension}`;
}

function syncSQLResultActions() {
  const available = sqlResultAvailable();
  const format = normalizeSQLResultFormat(sqlResultFormatSelect?.value || "csv");
  if (sqlResultFormatSelect) {
    sqlResultFormatSelect.disabled = !available;
    document.body.dataset.sqlResultFormat = format;
  }
  openSqlResultButton.textContent = t("sql.openResult");
  copySqlResultButton.textContent = t("sql.copy");
  exportSqlResultButton.textContent = t("sql.export");
  openSqlResultButton.disabled = !available;
  copySqlResultButton.disabled = !available;
  exportSqlResultButton.disabled = !available;
  updateCommandState();
}

function clearSQLResultSelection() {
  sqlResultSelectionAnchor = null;
  sqlResultSelectionRange = null;
  sqlResultContextTarget = null;
  document.body.dataset.sqlResultSelection = "";
  syncSQLResultSelection();
}

function normalizedSQLResultSelection() {
  if (!sqlResultSelectionRange) return null;
  return {
    startRow: Math.min(sqlResultSelectionRange.startRow, sqlResultSelectionRange.endRow),
    endRow: Math.max(sqlResultSelectionRange.startRow, sqlResultSelectionRange.endRow),
    startCol: Math.min(sqlResultSelectionRange.startCol, sqlResultSelectionRange.endCol),
    endCol: Math.max(sqlResultSelectionRange.startCol, sqlResultSelectionRange.endCol),
  };
}

function syncSQLResultSelection() {
  const range = normalizedSQLResultSelection();
  sqlResult.querySelectorAll("td[data-sql-row]").forEach((cell) => {
    const row = Number(cell.dataset.sqlRow);
    const col = Number(cell.dataset.sqlCol);
    const selectedCell = Boolean(
      range &&
      row >= range.startRow &&
      row <= range.endRow &&
      col >= range.startCol &&
      col <= range.endCol,
    );
    cell.classList.toggle("sql-selected", selectedCell);
    cell.setAttribute("aria-selected", String(selectedCell));
  });
  if (range) {
    document.body.dataset.sqlResultSelection = `${range.startRow}:${range.startCol}-${range.endRow}:${range.endCol}`;
  } else {
    document.body.dataset.sqlResultSelection = "";
  }
}

function selectSQLResultCell(row, col, extend = false) {
  const resultRows = lastSQLResult?.rows ?? [];
  const resultColumns = sqlResultColumns(lastSQLResult);
  if (row < 0 || col < 0 || row >= resultRows.length || col >= resultColumns.length) return;
  if (!extend || !sqlResultSelectionAnchor) {
    sqlResultSelectionAnchor = { row, col };
  }
  sqlResultSelectionRange = {
    startRow: sqlResultSelectionAnchor.row,
    startCol: sqlResultSelectionAnchor.col,
    endRow: row,
    endCol: col,
  };
  sqlResultContextTarget = { row, col };
  syncSQLResultSelection();
  const range = normalizedSQLResultSelection();
  const rowsSelected = range ? range.endRow - range.startRow + 1 : 0;
  const colsSelected = range ? range.endCol - range.startCol + 1 : 0;
  status.textContent = tf("sql.status.selected", {
    rows: formatCount(rowsSelected),
    cols: formatCount(colsSelected),
  });
}

function sqlResultTargetForCommand() {
  const resultRows = lastSQLResult?.rows ?? [];
  const resultColumns = sqlResultColumns(lastSQLResult);
  const range = normalizedSQLResultSelection();
  const target = sqlResultContextTarget ?? (range ? { row: range.startRow, col: range.startCol } : null);
  if (
    !target ||
    target.row < 0 ||
    target.col < 0 ||
    target.row >= resultRows.length ||
    target.col >= resultColumns.length
  ) {
    return null;
  }
  return target;
}

function sqlResultCellFromEvent(event) {
  const cell = event.target?.closest?.("td[data-sql-row]");
  if (!cell || !sqlResult.contains(cell)) return null;
  return {
    row: Number(cell.dataset.sqlRow),
    col: Number(cell.dataset.sqlCol),
  };
}

function sqlSelectionContains(row, col) {
  const range = normalizedSQLResultSelection();
  return Boolean(
    range &&
    row >= range.startRow &&
    row <= range.endRow &&
    col >= range.startCol &&
    col <= range.endCol,
  );
}

function renderSQLResultContextMenu(target, clientX, clientY) {
  if (!lastSQLResult) return;
  sqlResultContextTarget = { row: target.row, col: target.col };
  if (!sqlSelectionContains(target.row, target.col)) {
    selectSQLResultCell(target.row, target.col, false);
    sqlResultContextTarget = { row: target.row, col: target.col };
  }
  const resultColumns = sqlResultColumns(lastSQLResult);
  const columnName = resultColumns[target.col] || `Column ${target.col + 1}`;
  const heading = document.createElement("strong");
  heading.textContent = `SQL ${target.row + 1}, ${columnName}`;
  gridContextMenu.replaceChildren(heading);

  const addSeparator = () => gridContextMenu.append(document.createElement("hr"));
  const addItem = (label, action, options = {}) => {
    const button = document.createElement("button");
    button.type = "button";
    button.setAttribute("role", "menuitem");
    button.textContent = label;
    if (options.commandID) button.dataset.command = options.commandID;
    button.disabled = Boolean(options.disabled);
    button.addEventListener("click", async () => {
      closeGridContextMenu();
      await action();
    });
    gridContextMenu.append(button);
    return button;
  };
  const contextCommandIDs = [];
  const addCommand = (commandID, label = "", options = {}) => {
    const command = commandsById.get(commandID);
    contextCommandIDs.push(commandID);
    addItem(label || commandTitle(command || { id: commandID }), () => executeCommand(commandID), {
      commandID,
      disabled: options.disabled || !command || isCommandDisabled(command),
    });
  };

  const selectedMatrix = sqlSelectedResultMatrix(lastSQLResult);
  addCommand("sql.copyCell", t("sql.context.copyCell"));
  addCommand("sql.copyRow", t("sql.context.copyRow"));
  addCommand("sql.copyRowWithHeaders", t("sql.context.copyRowWithHeaders"));
  addCommand("sql.copyColumn", t("sql.context.copyColumn"));
  addCommand("sql.copyColumnWithHeader", t("sql.context.copyColumnWithHeader"));
  addSeparator();
  for (const format of sqlResultFormats) {
    const formatLabel = sqlResultFormatLabel(format);
    addCommand(`sql.copySelection${sqlResultFormatCommandSuffix(format)}`, tf("sql.context.copySelectionAs", { format: formatLabel }), {
      disabled: !selectedMatrix,
    });
  }
  addSeparator();
  for (const format of sqlResultFormats) {
    const formatLabel = sqlResultFormatLabel(format);
    addCommand(`sql.copyFullResult${sqlResultFormatCommandSuffix(format)}`, tf("sql.context.copyResultAs", { format: formatLabel }));
  }
  addSeparator();
  for (const format of sqlResultFormats) {
    const formatLabel = sqlResultFormatLabel(format);
    addCommand(`sql.exportResult${sqlResultFormatCommandSuffix(format)}`, tf("sql.context.exportResultAs", { format: formatLabel }));
  }
  addSeparator();
  addCommand("sql.openResult", t("sql.context.openResult"));
  addCommand("sql.clearSelection", t("sql.context.clearSelection"), { disabled: !selectedMatrix });

  gridContextMenu.hidden = false;
  const menuRect = gridContextMenu.getBoundingClientRect();
  const left = Math.min(Math.max(8, clientX), window.innerWidth - menuRect.width - 8);
  const top = Math.min(Math.max(8, clientY), window.innerHeight - menuRect.height - 8);
  gridContextMenu.style.left = `${left}px`;
  gridContextMenu.style.top = `${top}px`;
  gridContextMenu.dataset.target = "sql-result";
  document.body.dataset.gridContextTarget = "sql-result";
  document.body.dataset.sqlResultContext = `${target.row}:${target.col}`;
  document.body.dataset.sqlResultContextCommands = contextCommandIDs.join(",");
  document.body.dataset.gridContextCommands = contextCommandIDs.join(",");
}

function errorFromResponseText(text) {
  try {
    return JSON.parse(text).error ?? "unknown error";
  } catch {
    return text.trim() || "unknown error";
  }
}

function filenameFromDisposition(disposition) {
  if (!disposition) return "";
  const match = disposition.match(/filename="([^"]+)"/i);
  return match ? match[1] : "";
}

function triggerDownload(text, filename, contentType) {
  const blob = new Blob([text], { type: contentType });
  triggerDownloadBlob(blob, filename);
}

function triggerDownloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.hidden = true;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

async function writeClipboardText(text, options = {}) {
  const ensureCurrent = () => {
    if (options.isCurrent && !options.isCurrent()) throw new DOMException("Copy selection changed", "AbortError");
  };
  ensureCurrent();
  const html = options.html || "";
  if (html && navigator.clipboard?.write && typeof ClipboardItem !== "undefined") {
    try {
      await navigator.clipboard.write([
        new ClipboardItem({
          "text/plain": new Blob([text], { type: "text/plain" }),
          "text/html": new Blob([html], { type: "text/html" }),
        }),
      ]);
      document.body.dataset.clipboardFlavors = "text/html,text/plain";
      return;
    } catch {
      // Fall back to plain text below when rich clipboard writes are unavailable.
    }
  }
  try {
    ensureCurrent();
    await navigator.clipboard.writeText(text);
    document.body.dataset.clipboardFlavors = "text/plain";
    return;
  } catch (error) {
    ensureCurrent();
    if (!fallbackCopyText(text)) {
      document.body.dataset.clipboardFlavors = "unavailable";
      throw error;
    }
    document.body.dataset.clipboardFlavors = "text/plain:fallback";
  }
}

function fallbackCopyText(text) {
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.left = "-9999px";
  area.style.top = "0";
  document.body.append(area);
  area.focus();
  area.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } finally {
    area.remove();
    canvas.focus();
  }
  return ok;
}

async function pasteClipboard() {
  if (!documentId) return;
  if (!ensureEditable("Paste")) return;
  try {
    if (navigator.clipboard?.read) {
      try {
        const items = await navigator.clipboard.read();
        const html = await clipboardItemsText(items, "text/html");
        if (html && pasteHTMLTable(html)) return;
        const plain = await clipboardItemsText(items, "text/plain");
        if (plain) {
          pasteText(plain);
          return;
        }
      } catch {
        // Fall back to plain text read below when rich clipboard access is unavailable.
      }
    }
    const text = await navigator.clipboard.readText();
    pasteText(text);
  } catch (error) {
    status.textContent = localizedPasteStatus("failed", { message: error.message });
  }
}

async function clipboardItemsText(items, mimeType) {
  for (const item of items ?? []) {
    if (!Array.isArray(item.types) || !item.types.includes(mimeType)) continue;
    const blob = await item.getType(mimeType);
    return await blob.text();
  }
  return "";
}

function pasteHTMLTable(htmlText) {
  if (!ensureEditable("Paste")) return false;
  const matrix = parseHTMLTable(htmlText);
  if (!matrix.length) return false;
  pasteParsedMatrix(matrix, "html");
  return true;
}

function pasteText(text) {
  if (!ensureEditable("Paste")) return;
  const parsed = parsePlainTextMatrix(text);
  const matrix = parsed.matrix;
  if (!matrix.length) {
    status.textContent = localizedPasteStatus("empty");
    return;
  }
  pasteParsedMatrix(matrix, parsed.source);
}

function pasteParsedMatrix(matrix, source) {
  window.__opencsvLastPasteMatrix = matrix;
  document.body.dataset.pasteSource = source;
  document.body.dataset.pasteMatrix = `${matrix.length}:${Math.max(...matrix.map((row) => row.length), 0)}`;
  document.body.dataset.pastePreview = JSON.stringify(matrix).slice(0, 500);
  pasteMatrix(matrix);
}

function pasteMatrix(matrix) {
  if (!ensureEditable("Paste")) return;
  if (selected.row >= sourceRowCount) {
    status.textContent = t("edit.status.aggregateRowsViewOnly");
    return;
  }
  windowGeneration++;
  const edits = [];
  const startRow = selected.row;
  const startCol = selected.col;
  const previousRows = sourceRowCount;
  const previousColumns = columns.length;
  let pastedRows = 0;
  let pastedColumns = 0;
  for (let rowOffset = 0; rowOffset < matrix.length; rowOffset++) {
    const row = startRow + rowOffset;
    if (viewMapped && row >= sourceRowCount) break;
    const sourceRow = sourceRowForDisplayRow(row, "Paste");
    if (sourceRow == null) break;
    const record = rows.get(row) ?? [];
    const values = matrix[rowOffset] ?? [];
    pastedRows++;
    pastedColumns = Math.max(pastedColumns, values.length);
    for (let colOffset = 0; colOffset < values.length; colOffset++) {
      const col = startCol + colOffset;
      const sourceCol = sourceColForPasteTarget(col);
      while (record.length <= sourceCol) record.push("");
      record[sourceCol] = values[colOffset];
      edits.push({ row: sourceRow, col: sourceCol, value: values[colOffset] });
    }
    rows.set(row, record);
  }
  if (!edits.length) {
    status.textContent = localizedPasteStatus("empty");
    return;
  }
  ensureSourceRowsForEdits(edits);
  ensureSourceColumnsForEdits(edits);
  selected = {
    row: Math.min(totalRows - 1, startRow + Math.max(pastedRows, 1) - 1),
    col: Math.min(columns.length - 1, startCol + Math.max(pastedColumns, 1) - 1),
  };
  selectionAnchor = { row: startRow, col: startCol };
  document.body.dataset.pasteExtent = `${startRow}:${startCol}-${selected.row}:${selected.col}:${edits.length}`;
  document.body.dataset.pasteExpanded = `${previousRows}->${sourceRowCount}:${previousColumns}->${columns.length}`;
  autoFitColumnsForEdits(edits);
  syncCellValueAfterEdit();
  submitCellEdits(edits, startRow, localizedPasteStatus("pasted", { count: formatCount(edits.length) }));
}

function formatMatrix(matrix, format) {
  if (format === "csv") return matrixToCSV(matrix);
  if (format === "markdown") return matrixToMarkdown(matrix);
  if (format === "json") return JSON.stringify(matrix, null, 2);
  if (format === "html") return matrixToHTML(matrix);
  if (format === "sql") return matrixToSQLValues(matrix);
  if (format === "latex") return matrixToLaTeX(matrix);
  return matrix.map((row) => row.join("\t")).join("\n");
}

function matrixToCSV(matrix) {
  return matrix
    .map((row) => row.map(csvEscape).join(","))
    .join("\n");
}

function csvEscape(value) {
  const text = String(value ?? "");
  if (!/[",\r\n]/.test(text)) return text;
  return `"${text.replaceAll('"', '""')}"`;
}

function matrixToMarkdown(matrix) {
  if (!matrix.length) return "";
  const lines = [];
  lines.push(markdownRow(matrix[0]));
  lines.push(`|${matrix[0].map(() => " --- ").join("|")}|`);
  for (const row of matrix.slice(1)) lines.push(markdownRow(row));
  return lines.join("\n");
}

function markdownRow(row) {
  return `| ${row.map((value) => String(value ?? "").replaceAll("|", "\\|").replaceAll("\n", "<br>")).join(" | ")} |`;
}

function matrixToHTML(matrix) {
  if (!matrix.length) return "";
  const rowsHtml = matrix
    .map((row) => `    <tr>${row.map((value) => `<td>${escapeHTML(value)}</td>`).join("")}</tr>`)
    .join("\n");
  return `<table>\n  <tbody>\n${rowsHtml}\n  </tbody>\n</table>`;
}

function escapeHTML(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function matrixToSQLValues(matrix) {
  if (!matrix.length) return "";
  const rowsSql = matrix
    .map((row) => `  (${row.map((value) => `'${String(value ?? "").replaceAll("'", "''")}'`).join(", ")})`)
    .join(",\n");
  return `VALUES\n${rowsSql};`;
}

function matrixToLaTeX(matrix) {
  if (!matrix.length) return "";
  const cols = Math.max(1, ...matrix.map((row) => row.length));
  const rows = matrix
    .map((row) => {
      const padded = Array.from({ length: cols }, (_, index) => escapeLaTeX(row[index] ?? ""));
      return padded.join(" & ");
    })
    .join(" \\\\\n");
  return `\\begin{tabular}{${"l".repeat(cols)}}\n${rows}\n\\end{tabular}`;
}

function escapeLaTeX(value) {
  return String(value ?? "")
    .replaceAll("\\", "\\textbackslash{}")
    .replaceAll("&", "\\&")
    .replaceAll("%", "\\%")
    .replaceAll("$", "\\$")
    .replaceAll("#", "\\#")
    .replaceAll("_", "\\_")
    .replaceAll("{", "\\{")
    .replaceAll("}", "\\}")
    .replaceAll("~", "\\textasciitilde{}")
    .replaceAll("^", "\\textasciicircum{}")
    .replaceAll("|", "\\textbar{}")
    .replaceAll("\n", "\\\\ ");
}

function parsePlainTextMatrix(text) {
  const input = String(text ?? "");
  if (hasUnquotedDelimiter(input, "\t")) {
    return { matrix: parseTSV(text), source: "tsv" };
  }
  if (hasUnquotedDelimiter(input, ",")) {
    return { matrix: parseCSV(text), source: "csv" };
  }
  return { matrix: parseTSV(text), source: "tsv" };
}

function hasUnquotedDelimiter(text, delimiter) {
  let quoted = false;
  let fieldStart = true;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quoted) {
      if (char === '"') {
        if (text[index + 1] === '"') {
          index++;
        } else {
          quoted = false;
        }
      }
      continue;
    }
    if (char === '"' && fieldStart) {
      quoted = true;
      fieldStart = false;
    } else if (char === "," || char === "\t") {
      if (char === delimiter) return true;
      fieldStart = true;
    } else if (char === "\r" || char === "\n") {
      if (char === "\r" && text[index + 1] === "\n") index++;
      fieldStart = true;
    } else {
      fieldStart = false;
    }
  }
  return false;
}

function parseTSV(text) {
  return parseDelimitedText(text, "\t");
}

function parseCSV(text) {
  return parseDelimitedText(text, ",");
}

function parseDelimitedText(text, delimiter) {
  if (!text) return [];
  if (text.replaceAll("\r", "").replaceAll("\n", "") === "") return [];
  const matrix = [];
  let row = [];
  let field = "";
  let quoted = false;
  let fieldStart = true;
  let rowBreak = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quoted) {
      if (char === '"') {
        if (text[index + 1] === '"') {
          field += '"';
          index++;
        } else {
          quoted = false;
        }
        rowBreak = false;
        continue;
      }
      if (char === "\r") {
        if (text[index + 1] === "\n") index++;
        field += "\n";
      } else {
        field += char;
      }
      rowBreak = false;
      continue;
    }
    if (char === '"' && fieldStart) {
      quoted = true;
      fieldStart = false;
      rowBreak = false;
    } else if (char === delimiter) {
      row.push(field);
      field = "";
      fieldStart = true;
      rowBreak = false;
    } else if (char === "\r" || char === "\n") {
      if (char === "\r" && text[index + 1] === "\n") index++;
      row.push(field);
      field = "";
      matrix.push(row);
      row = [];
      fieldStart = true;
      rowBreak = true;
    } else {
      field += char;
      fieldStart = false;
      rowBreak = false;
    }
  }
  if (!rowBreak || row.length > 0 || field.length > 0) {
    row.push(field);
    matrix.push(row);
  }
  return matrix;
}

function parseHTMLTable(htmlText) {
  if (!htmlText || String(htmlText).trim() === "") return [];
  const parser = new DOMParser();
  const doc = parser.parseFromString(String(htmlText), "text/html");
  const table = doc.querySelector("table");
  if (!table) return [];
  const matrix = [];
  const occupied = new Map();
  const rows = Array.from(table.rows ?? []);
  rows.forEach((tableRow, rowIndex) => {
    const row = matrix[rowIndex] ?? [];
    let colIndex = 0;
    while (occupied.get(`${rowIndex}:${colIndex}`)) {
      row[colIndex] = row[colIndex] ?? "";
      colIndex++;
    }
    for (const cell of Array.from(tableRow.cells ?? [])) {
      while (occupied.get(`${rowIndex}:${colIndex}`)) {
        row[colIndex] = row[colIndex] ?? "";
        colIndex++;
      }
      const colspan = Math.max(1, Number.parseInt(cell.getAttribute("colspan") || "1", 10) || 1);
      const rowspan = Math.max(1, Number.parseInt(cell.getAttribute("rowspan") || "1", 10) || 1);
      row[colIndex] = htmlTableCellText(cell);
      for (let colOffset = 1; colOffset < colspan; colOffset++) {
        row[colIndex + colOffset] = row[colIndex + colOffset] ?? "";
      }
      for (let rowOffset = 1; rowOffset < rowspan; rowOffset++) {
        for (let colOffset = 0; colOffset < colspan; colOffset++) {
          occupied.set(`${rowIndex + rowOffset}:${colIndex + colOffset}`, true);
        }
      }
      colIndex += colspan;
    }
    while (occupied.get(`${rowIndex}:${colIndex}`)) {
      row[colIndex] = row[colIndex] ?? "";
      colIndex++;
    }
    matrix[rowIndex] = row;
  });
  return matrix.filter((row) => row.some((value) => value !== ""));
}

function htmlTableCellText(cell) {
  const clone = cell.cloneNode(true);
  for (const br of clone.querySelectorAll("br")) {
    br.replaceWith("\n");
  }
  return clone.textContent.replaceAll("\u00a0", " ");
}

window.__opencsvParseTSV = parseTSV;
window.__opencsvParseCSV = parseCSV;
window.__opencsvParsePlainTextMatrix = parsePlainTextMatrix;
window.__opencsvParseHTMLTable = parseHTMLTable;

function updateFileList(name, detail, rowCount, options = {}) {
  const group = currentOpenTargetGroup(options);
  const entryDocumentId = options.documentId || documentId;
  const previousKind = activeFileEntry?.documentId === entryDocumentId ? activeFileEntry.sourceKind : "";
  activeFileEntry = {
    name,
    detail,
    rowCount,
    documentId: entryDocumentId,
    sourceKind: options.sourceKind || previousKind || "file",
    group,
    dirty,
    readOnly,
    largeRead,
  };
  currentEditorTabGroup = group;
  if (activeFileEntry.documentId) editorGroupActiveTabs[group] = activeFileEntry.documentId;
  if (options.tab !== false) upsertOpenFileTab(activeFileEntry);
  if (options.remember) rememberRecentFile(activeFileEntry);
  renderFileList();
  syncAppTitle();
}

function renderFileList() {
  fileList.replaceChildren();
  const welcomeActions = document.querySelector("#welcomeActions");
  const recentList = document.querySelector("#recentFiles");
  const recentMenu = document.querySelector("#recentMenuFiles");
  welcomeActions.replaceChildren();
  recentList.replaceChildren();
  recentMenu.replaceChildren();
  if (!activeFileEntry) {
    document.body.dataset.openTabCount = "0";
    document.body.dataset.openTabs = "";
    document.body.dataset.activeOpenTab = "";
    document.body.dataset.activeOpenTabVisible = "";
    renderStartActions();
  } else {
    renderOpenFileTabs();
  }

  const openDetails = new Set(openFileTabs.map((item) => item.detail).filter(Boolean));
  const recent = recentFiles().filter((item) => !openDetails.has(item.detail));
  if (recent.length > 0) {
    const label = document.createElement("div");
    label.className = "file-section-label";
    label.textContent = t("file.recent");
    recentMenu.append(label);
    for (const item of recent) {
      recentList.append(fileButton(item, { onClick: () => openRecentFile(item) }));
      recentMenu.append(fileButton(item, { onClick: () => openRecentFile(item) }));
    }
  }
  workbench.sync({ hasDocument: Boolean(documentId), mode: viewMode });
  ensureActiveOpenFileTabVisible();
}

function renderOpenFileTabs() {
  const tabs = openFileTabs.length ? openFileTabs : [activeFileEntry].filter(Boolean);
  fileList.setAttribute("aria-label", t("file.openTabs"));
  for (const tab of tabs) {
    const isActive = tab.documentId && tab.documentId === documentId;
    fileList.append(fileTabItem(tab, isActive));
  }
  document.body.dataset.openTabCount = String(tabs.length);
  document.body.dataset.openTabs = tabs.map((tab) => `${tab.documentId || ""}:${tabGroup(tab)}:${tab.name}`).join("|");
  document.body.dataset.activeOpenTab = activeFileEntry?.documentId || documentId || "";
}

function openFileTabKey(entry) {
  return entry?.documentId || entry?.detail || entry?.name || "";
}

function upsertOpenFileTab(entry) {
  const key = openFileTabKey(entry);
  if (!key) return;
  const existing = openFileTabs.find((item) => (
    openFileTabKey(item) === key || (entry.detail && item.detail === entry.detail && !entry.largeRead && !item.largeRead)
  ));
  const group = normalizeEditorGroup(entry.group || existing?.group || currentEditorTabGroup || activeEditorGroup);
  const next = {
    ...entry,
    group,
    dirty,
    readOnly,
    viewState: entry.viewState ?? currentOpenFileTabState(),
  };
  if (next.documentId === documentId) {
    currentEditorTabGroup = group;
    editorGroupActiveTabs[group] = next.documentId;
  }
  let updated = false;
  openFileTabs = openFileTabs.map((item) => {
    const matches = openFileTabKey(item) === key || (entry.detail && item.detail === entry.detail && !entry.largeRead && !item.largeRead);
    if (!matches) return item;
    updated = true;
    return next;
  });
  if (!updated) openFileTabs = [...openFileTabs, next];
}

function currentOpenFileTabState() {
  return {
    selected: { ...selected },
    selectionAnchor: { ...selectionAnchor },
    scrollX: Math.max(0, Math.round(scrollX)),
    scrollY: Math.max(0, Math.round(scrollY)),
    viewMode,
    sqlState: currentSQLConsoleState(),
  };
}

function currentSQLConsoleState() {
  return {
    query: sqlInput?.value ?? "",
    result: cloneSQLResult(lastSQLResult),
    selection: normalizedSQLResultSelection(),
    format: normalizeSQLResultFormat(sqlResultFormatSelect?.value || "csv"),
    paneSize: currentSQLPaneSize(),
  };
}

function normalizeSQLPaneSize(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return defaultSQLPaneSize;
  return Math.max(minSQLPaneSize, Math.min(maxSQLPaneSize, Math.round(parsed)));
}

function currentSQLPaneSize() {
  return normalizeSQLPaneSize(sqlPaneSizeInput?.value || defaultSQLPaneSize);
}

function applySQLPaneSize(value, options = {}) {
  const paneSize = normalizeSQLPaneSize(value);
  if (sqlPaneSizeInput) {
    sqlPaneSizeInput.value = String(paneSize);
    sqlPaneSizeInput.setAttribute("aria-valuetext", `${paneSize}px`);
  }
  sqlPanel?.style.setProperty("--sql-result-height", `${paneSize}px`);
  document.body.dataset.sqlPaneSize = String(paneSize);
  if (options.sync !== false) syncActiveSQLConsoleTabState();
  return paneSize;
}

function cloneSQLResult(result) {
  if (!result) return null;
  try {
    return JSON.parse(JSON.stringify(result));
  } catch {
    return null;
  }
}

function captureActiveOpenFileTabState() {
  if (!activeFileEntry) return;
  const key = openFileTabKey(activeFileEntry);
  if (!key) return;
  openFileTabs = openFileTabs.map((tab) => (
    openFileTabKey(tab) === key
      ? {
        ...tab,
        name: activeFileEntry.name,
        detail: activeFileEntry.detail,
        rowCount: totalRows,
        group: currentEditorTabGroup,
        dirty,
        readOnly,
        viewState: currentOpenFileTabState(),
      }
      : tab
  ));
}

function syncActiveFileEntryState() {
  if (!activeFileEntry) return;
  activeFileEntry = {
    ...activeFileEntry,
    documentId: activeFileEntry.documentId || documentId,
    rowCount: totalRows,
    group: currentEditorTabGroup,
    dirty,
    readOnly,
  };
  upsertOpenFileTab(activeFileEntry);
  renderFileList();
}

function syncActiveSQLConsoleTabState() {
  if (!activeFileEntry) return;
  const key = openFileTabKey(activeFileEntry);
  if (!key) return;
  const state = currentOpenFileTabState();
  openFileTabs = openFileTabs.map((tab) => (
    openFileTabKey(tab) === key
      ? { ...tab, viewState: state }
      : tab
  ));
  document.body.dataset.sqlTabState = `${compactSQLQuery(state.sqlState.query)}:${state.sqlState.result?.rows?.length ?? 0}:pane${state.sqlState.paneSize}`;
}

function restoreOpenFileTabState(tab) {
  const state = tab?.viewState;
  if (!state) return;
  const maxRow = Math.max(0, sourceRowCount - 1);
  const maxCol = Math.max(0, columns.length - 1);
  selected = {
    row: Math.max(0, Math.min(maxRow, Number(state.selected?.row) || 0)),
    col: Math.max(0, Math.min(maxCol, Number(state.selected?.col) || 0)),
  };
  selectionAnchor = {
    row: Math.max(0, Math.min(maxRow, Number(state.selectionAnchor?.row) || selected.row)),
    col: Math.max(0, Math.min(maxCol, Number(state.selectionAnchor?.col) || selected.col)),
  };
  scrollX = Math.max(0, Math.min(maxHorizontalScroll(), Number(state.scrollX) || 0));
  scrollY = Math.max(0, Math.min(maxVerticalScroll(), Number(state.scrollY) || 0));
  wheelRemainderY = 0;
  restoreSQLConsoleState(state.sqlState);
  if (state.viewMode && state.viewMode !== viewMode) setViewMode(state.viewMode);
}

function restoreSQLConsoleState(state) {
  const query = typeof state?.query === "string" ? state.query : defaultSQLQuery;
  sqlInput.value = query;
  lastSQLResult = state?.result && typeof state.result === "object" ? cloneSQLResult(state.result) : null;
  if (sqlResultFormatSelect && state?.format) {
    sqlResultFormatSelect.value = normalizeSQLResultFormat(state.format);
  }
  const paneSize = applySQLPaneSize(state?.paneSize, { sync: false });
  if (lastSQLResult) {
    renderSQLResult(lastSQLResult);
  } else {
    sqlResult.replaceChildren(emptySQLNode(t("sql.empty.prompt")));
    clearSQLResultSelection();
    syncSQLResultActions();
  }
  const selection = state?.selection;
  if (selection && lastSQLResult) {
    sqlResultSelectionAnchor = {
      row: Math.max(0, Number(selection.startRow) || 0),
      col: Math.max(0, Number(selection.startCol) || 0),
    };
    sqlResultSelectionRange = {
      startRow: Math.max(0, Number(selection.startRow) || 0),
      startCol: Math.max(0, Number(selection.startCol) || 0),
      endRow: Math.max(0, Number(selection.endRow) || 0),
      endCol: Math.max(0, Number(selection.endCol) || 0),
    };
    syncSQLResultSelection();
  }
  document.body.dataset.sqlTabState = `${compactSQLQuery(query)}:${lastSQLResult?.rows?.length ?? 0}:pane${paneSize}`;
}

async function switchOpenFileTab(targetDocumentId, options = {}) {
  const tab = openFileTabs.find((item) => item.documentId === targetDocumentId);
  if (!tab?.documentId) return;
  const activation = beginDocumentActivation(targetDocumentId);
  captureActiveOpenFileTabState();
  const targetGroup = normalizeEditorGroup(options.group || tab.group || activeEditorGroup);
  currentEditorTabGroup = targetGroup;
  activeEditorGroup = targetGroup;
  editorGroupActiveTabs[targetGroup] = tab.documentId;
  setOpenFileTabGroup(tab.documentId, targetGroup);
  status.textContent = tf("file.status.switchingTab", { name: tab.name });
  let payload;
  try {
    payload = await requestDocumentActivation(`/api/session?id=${encodeURIComponent(tab.documentId)}`, {}, activation, false);
  } catch (error) {
    status.textContent = tf("file.status.openTabUnavailable", { message: error.message });
    return;
  }
  if (!payload || !openFileTabs.some(item => item.documentId === targetDocumentId)) return;
  const session = payload.session;
  documentId = session.id;
  readOnly = Boolean(session.readOnly);
  externalFileChanged = false;
  const detail = session.originalPath || session.workingPath || session.document?.metadata?.path || tab.detail;
  pathInput.value = pathInputValueForOpenSession(session, detail, tab.name);
  updateFormatRulePlaceholder(detail);
  const document = {
    ...session.document,
    metadata: { ...session.document.metadata, path: detail },
  };
  metadata = document.metadata;
  clearStructureClipboard();
  loadDocument(document, session.largeRead, session.largeView);
  dirty = Boolean(session.dirty);
  restoreOpenFileTabState(tab);
  resetRowCache();
  windowStart = 0;
  windowEnd = 0;
  await maybeLoadWindow(selected.row);
  if (activation !== documentActivationVersion) return;
  updateFileList(session.displayName || tab.name || fileNameFromPath(detail), detail, totalRows, {
    documentId,
    sourceKind: session.sourceKind,
    remember: false,
    group: targetGroup,
  });
  window.document.body.dataset.editorGroupSwitch = `${targetGroup}:${activeFileEntry.name}`;
  draw();
  startFileStatusChecks();
  await checkFileStatus(false);
  if (activation !== documentActivationVersion) return;
  status.textContent = tf("file.status.switchedTab", { name: activeFileEntry.name });
}

function pathInputValueForOpenSession(session, detail, fallbackName = "") {
  const sourceKind = String(session?.sourceKind || "").toLowerCase();
  if (sourceKind === "stdin") return "stdin";
  if (sourceKind === "upload" || sourceKind === "sql-result") return session?.displayName || fallbackName || detail || "";
  return detail || session?.displayName || fallbackName || "";
}

async function closeActiveOpenFileTab() {
  if (!documentId) return;
  await closeOpenFileTab(documentId);
}

async function closeOpenFileTab(targetDocumentId, options = {}) {
  if (!targetDocumentId) return false;
  const invalidatedActivation = documentActivationTarget === targetDocumentId || documentId === targetDocumentId;
  if (invalidatedActivation) beginDocumentActivation();
  const activation = documentActivationVersion;
  const target = openFileTabs.find((item) => item.documentId === targetDocumentId)
    || (activeFileEntry?.documentId === targetDocumentId ? activeFileEntry : null);
  const transfer = fileTransfers.get(targetDocumentId);
  const resumeTransfer = await transfer?.pause();
  let response, payload;
  try {
    response = await fetch("/api/close", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        documentId: targetDocumentId,
        force: Boolean(options.force),
      }),
    });
    payload = await response.json();
    if (response.ok) await transfer?.close();
  } finally {
    resumeTransfer?.();
  }
  if (!response.ok) {
    if (invalidatedActivation && activation === documentActivationVersion) startFileStatusChecks();
    const message = payload.error ?? "close failed";
    document.body.dataset.closeTabBlocked = `${targetDocumentId}:${message}`;
    if (message === "document has unsaved changes" && !options.force) {
      openDirtyClosePanel(target, message);
    }
    status.textContent = message === "document has unsaved changes"
      ? tf("dirtyClose.status.saveBeforeClosing", { name: target?.name ?? t("dirtyClose.unsavedDocument") })
      : tf("dirtyClose.status.closeFailed", { message });
    return false;
  }

  fileTransfers.delete(targetDocumentId);
  stopLargeFindJob(targetDocumentId, false);
  largeViews.forget(targetDocumentId);
  const closedName = target?.name || payload.displayName || "tab";
  const closedGroup = tabGroup(target);
  const targetDraftID = target?.detail && target.detail !== "temporary upload"
    ? target.detail
    : [target?.name || "untitled", targetDocumentId].filter(Boolean).join(":");
  await clearDirtyDraft(targetDraftID);
  document.body.dataset.closedOpenTab = `${targetDocumentId}:${closedName}`;
  document.body.dataset.closeTabBlocked = "";
  openFileTabs = openFileTabs.filter((item) => item.documentId !== targetDocumentId);
  if (editorGroupActiveTabs[closedGroup] === targetDocumentId) {
    editorGroupActiveTabs[closedGroup] = tabForEditorGroup(closedGroup)?.documentId || "";
  }
  if (targetDocumentId === documentId) {
    const next = tabForEditorGroup(closedGroup)
      || tabForEditorGroup(closedGroup === "primary" ? "secondary" : "primary")
      || openFileTabs[openFileTabs.length - 1];
    if (next?.documentId) {
      await switchOpenFileTab(next.documentId, { group: tabGroup(next) });
      status.textContent = tf("dirtyClose.status.closed", { name: closedName });
      return true;
    }
    clearCurrentDocumentState(closedName);
    return true;
  }

  syncEditorGroupActiveTabs();
  renderEditorGroups();
  renderFileList();
  if (invalidatedActivation && activation === documentActivationVersion) startFileStatusChecks();
  status.textContent = tf("dirtyClose.status.closed", { name: closedName });
  return true;
}

function openDirtyClosePanel(tab, message = "document has unsaved changes") {
  if (!tab?.documentId || !dirtyClosePanel) return;
  pendingDirtyCloseTab = {
    documentId: tab.documentId,
    name: tab.name || t("dirtyClose.unsavedDocument"),
    detail: tab.detail || "",
  };
  updateDirtyClosePanel();
  dirtyClosePanel.hidden = false;
  document.body.dataset.closeTabConfirm = `${pendingDirtyCloseTab.documentId}:${pendingDirtyCloseTab.name}`;
  document.body.dataset.closeTabConfirmReason = message;
  discardDirtyCloseButton.focus();
}

function updateDirtyClosePanel() {
  if (!pendingDirtyCloseTab || !dirtyClosePanel) return;
  dirtyCloseName.textContent = pendingDirtyCloseTab.name;
  dirtyCloseDetail.textContent = pendingDirtyCloseTab.detail
    ? tf("dirtyClose.message.detail", { detail: pendingDirtyCloseTab.detail })
    : t("dirtyClose.message.generic");
}

function closeDirtyClosePanel() {
  if (!dirtyClosePanel) return;
  dirtyClosePanel.hidden = true;
  pendingDirtyCloseTab = null;
  document.body.dataset.closeTabConfirm = "";
  document.body.dataset.closeTabConfirmReason = "";
}

async function confirmDirtyCloseDiscard() {
  if (!pendingDirtyCloseTab) return;
  const target = { ...pendingDirtyCloseTab };
  closeDirtyClosePanel();
  const closed = await closeOpenFileTab(target.documentId, { force: true });
  if (closed) {
    document.body.dataset.closeTabDiscarded = `${target.documentId}:${target.name}`;
  }
}

function clearCurrentDocumentState(closedName = "") {
  beginDocumentActivation();
  largeRead = null;
  largeView = null;
  largeViewError = "";
  largeReadNote = "";
  syncLargeReadUI();
  if (fileStatusTimer) clearInterval(fileStatusTimer);
  fileStatusTimer = 0;
  windowGeneration++;
  loadingWindow = false;
  documentId = "";
  activeFileEntry = null;
  currentEditorTabGroup = "primary";
  activeEditorGroup = "primary";
  editorGroupActiveTabs = { primary: "", secondary: "" };
  metadata = null;
  resetRowCache();
  windowStart = 0;
  windowEnd = 0;
  sourceRowCount = 0;
  aggregateRows = [];
  syncTotalRows();
  columns = [];
  allColumns = [];
  hiddenSourceColumns = new Set();
  selected = { row: 0, col: 0 };
  selectionAnchor = { row: 0, col: 0 };
  scrollX = 0;
  scrollY = 0;
  wheelRemainderY = 0;
  dirty = false;
  readOnly = false;
  externalFileChanged = false;
  externalChangePanelDismissed = false;
  viewMapped = false;
  clearSortState();
  clearActiveFilter();
  invalidateFindState();
  setSmartSelectionRanges([]);
  clearStructureClipboard();
  renderFileList();
  draw();
  status.textContent = closedName ? tf("dirtyClose.status.closed", { name: closedName }) : t("dirtyClose.status.closedTab");
}

function renderStartActions() {
  const newFileButton = document.createElement("button");
  newFileButton.className = "file-button file-action";
  newFileButton.type = "button";
  newFileButton.append(fileText(t("start.newFile"), t("start.newHelp")));
  newFileButton.addEventListener("click", () => {
    void createNewFile();
  });

  const openPathButton = document.createElement("button");
  openPathButton.className = "file-button file-action";
  openPathButton.type = "button";
  openPathButton.append(fileText(t("start.openCsv"), t("start.openHelp")));
  openPathButton.addEventListener("click", () => {
    workbench.openFileDialog();
  });

  const settingsButton = document.createElement("button");
  settingsButton.className = "file-button file-action";
  settingsButton.type = "button";
  settingsButton.append(fileText(t("start.settings"), t("start.settingsHelp")));
  settingsButton.addEventListener("click", () => openSettingsPanel());

  const commandsButton = document.createElement("button");
  commandsButton.className = "file-button file-action";
  commandsButton.type = "button";
  commandsButton.append(fileText(t("command.paletteAria"), ""));
  commandsButton.addEventListener("click", () => openCommandPalette());

  for (const [button, icon] of [[newFileButton, "file-plus-2"], [openPathButton, "folder-open"], [settingsButton, "settings-2"], [commandsButton, "list-filter"]]) {
    workbench.setIcon(button, icon);
  }
  const target = document.querySelector("#welcomeActions");
  target.append(newFileButton, openPathButton, settingsButton, commandsButton);

  const drafts = dirtyDrafts();
  if (drafts.length > 0) {
    const label = document.createElement("div");
    label.className = "file-section-label";
    label.textContent = t("recovery.section");
    target.append(label);
    for (const draft of drafts) {
      target.append(recoveryDraftItem(draft));
    }
  }
}

function recoveryDraftItem(draft) {
  const row = document.createElement("div");
  row.className = "recovery-draft-row";
  row.dataset.draftId = draft.id || "";
  const restoreButton = fileButton({
    name: draft.name || t("recovery.draftName"),
    detail: draft.detail || t("recovery.detail"),
    rowCount: Number.isFinite(draft.rowCount) ? draft.rowCount : null,
  }, {
    onClick: () => {
      void restoreDirtyDraft(draft.id);
    },
  });
  const discardButton = document.createElement("button");
  discardButton.className = "file-tab-close";
  discardButton.type = "button";
  discardButton.textContent = "x";
  discardButton.title = tf("recovery.discardAria", { name: draft.name || t("recovery.draftName") });
  discardButton.setAttribute("aria-label", discardButton.title);
  discardButton.addEventListener("click", (event) => {
    event.stopPropagation();
    discardDirtyDraft(draft.id);
  });
  row.append(restoreButton, discardButton);
  return row;
}

function fileTabItem(tab, isActive) {
  const row = document.createElement("div");
  row.className = isActive ? "file-tab-row active" : "file-tab-row";
  if (tab.documentId) row.dataset.documentId = tab.documentId;
  row.dataset.editorGroup = tabGroup(tab);
  row.dataset.dirty = String(Boolean(tab.dirty));
  row.append(fileButton(tab, {
    active: isActive,
    onClick: () => {
      if (isActive) {
        beginDocumentActivation(tab.documentId);
        startFileStatusChecks();
        void focusEditorGroup(tabGroup(tab), { activateTab: false });
        draw();
        return;
      }
      void switchOpenFileTab(tab.documentId, { group: tabGroup(tab) });
    },
  }));

  const closeButton = document.createElement("button");
  closeButton.className = "file-tab-close";
  closeButton.type = "button";
  closeButton.textContent = "Close";
  workbench.setIcon(closeButton, "x", true);
  closeButton.title = tf("file.closeTabAria", { name: tab.name });
  closeButton.setAttribute("aria-label", closeButton.title);
  if (tab.documentId) closeButton.dataset.documentId = tab.documentId;
  closeButton.addEventListener("click", (event) => {
    event.stopPropagation();
    void closeOpenFileTab(tab.documentId);
  });
  row.append(closeButton);
  return row;
}

function ensureActiveOpenFileTabVisible() {
  const activeTab = fileList.querySelector(".file-tab-row.active");
  if (activeTab) {
    scrollOpenFileTabIntoView(activeTab);
  }
  window.scrollTo(0, 0);
  openTabVisibilitySequence += 1;
  document.body.dataset.openTabVisibilityCheck = `${openTabVisibilitySequence}:${activeTab?.dataset.documentId || ""}`;
  syncOpenFileTabOverflowState();
  window.requestAnimationFrame(() => {
    const currentActiveTab = fileList.querySelector(".file-tab-row.active");
    if (currentActiveTab) {
      scrollOpenFileTabIntoView(currentActiveTab);
    }
    syncOpenFileTabOverflowState();
  });
}

function scrollOpenFileTabIntoView(tabNode) {
  const padding = 4;
  const tabTop = tabNode.offsetLeft;
  const tabBottom = tabTop + tabNode.offsetWidth;
  const viewTop = fileList.scrollLeft;
  const viewBottom = viewTop + fileList.clientWidth;
  if (tabTop < viewTop) {
    fileList.scrollLeft = Math.max(0, tabTop - padding);
  } else if (tabBottom > viewBottom) {
    fileList.scrollLeft = Math.max(0, tabBottom - fileList.clientWidth + padding);
  }
}

function syncOpenFileTabOverflowState() {
  const activeTab = fileList.querySelector(".file-tab-row.active");
  const listRect = fileList.getBoundingClientRect();
  const activeRect = activeTab?.getBoundingClientRect();
  const overflows = fileList.scrollWidth > fileList.clientWidth + 1;
  const visible = Boolean(
    activeRect &&
    activeRect.left >= listRect.left - 1 &&
    activeRect.right <= listRect.right + 1,
  );
  document.body.dataset.openTabOverflow = overflows ? "true" : "false";
  document.body.dataset.openTabScrollTop = String(Math.round(fileList.scrollTop));
  document.body.dataset.activeOpenTabVisible = activeTab ? String(visible) : "";
}

function fileButton(entry, options = {}) {
  const button = document.createElement("button");
  button.className = options.active ? "file-button active" : "file-button";
  button.type = "button";
  button.title = entry.detail;
  if (entry.documentId) button.dataset.documentId = entry.documentId;
  button.append(fileText(entry.name, fileMeta(entry)));
  if (options.onClick) button.addEventListener("click", options.onClick);
  return button;
}

function fileText(name, metaText) {
  const fragment = document.createDocumentFragment();
  const title = document.createElement("span");
  title.className = "file-name";
  title.textContent = name;

  const meta = document.createElement("span");
  meta.className = "file-meta";
  meta.textContent = metaText;

  fragment.append(title, meta);
  return fragment;
}

function fileMeta(entry) {
  const rowsText = entry.largeRead ? largeReadRowsLabel(entry.rowCount, entry.largeRead, largeViews.get(entry.documentId)?.status || null) : Number.isFinite(entry.rowCount)
    ? tf(entry.rowCount === 1 ? "file.row" : "file.rows", { count: entry.rowCount.toLocaleString() })
    : t("file.recentFile");
  const flags = [];
  if (entry.dirty) flags.push(t("file.flag.edited"));
  if (entry.readOnly) flags.push(t("file.flag.readOnly"));
  const flagText = flags.length ? ` · ${flags.join(", ")}` : "";
  return `${rowsText}${flagText} · ${entry.detail}`;
}

function recentFiles() {
  try {
    const parsed = JSON.parse(localStorage.getItem(recentFilesStorageKey) || "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item) => item && typeof item.detail === "string" && item.detail)
      .map((item) => ({
        name: String(item.name || fileNameFromPath(item.detail)),
        detail: item.detail,
        rowCount: Number.isFinite(item.rowCount) ? item.rowCount : null,
        lastOpened: Number.isFinite(item.lastOpened) ? item.lastOpened : 0,
      }))
      .sort((left, right) => right.lastOpened - left.lastOpened)
      .slice(0, recentFilesLimit);
  } catch {
    return [];
  }
}

function rememberRecentFile(entry) {
  if (!entry?.detail || entry.detail === "temporary upload") return;
  const next = [
    { ...entry, lastOpened: Date.now() },
    ...recentFiles().filter((item) => item.detail !== entry.detail),
  ].slice(0, recentFilesLimit);
  try {
    localStorage.setItem(recentFilesStorageKey, JSON.stringify(next));
  } catch {
    status.textContent = t("file.status.recentSaveFailed");
  }
}

function removeRecentFile(detail) {
  const next = recentFiles().filter((item) => item.detail !== detail);
  try {
    localStorage.setItem(recentFilesStorageKey, JSON.stringify(next));
  } catch {
    status.textContent = t("file.status.recentUpdateFailed");
  }
}

function legacyDirtyDrafts() {
  try {
    const parsed = JSON.parse(localStorage.getItem(dirtyDraftsStorageKey) || "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item) => item && typeof item.id === "string" && typeof item.csv === "string" && item.csv)
      .map((item) => ({
        id: item.id,
        name: String(item.name || t("recovery.draftFile")),
        detail: String(item.detail || t("recovery.detail")),
        csv: item.csv,
        rowCount: Number.isFinite(item.rowCount) ? item.rowCount : null,
        columnCount: Number.isFinite(item.columnCount) ? item.columnCount : null,
        updatedAt: Number.isFinite(item.updatedAt) ? item.updatedAt : 0,
      }))
      .sort((left, right) => right.updatedAt - left.updatedAt)
      .slice(0, dirtyDraftsLimit);
  } catch {
    return [];
  }
}

function dirtyDrafts() {
  return dirtyDraftCache;
}

async function initializeDirtyDrafts() {
  const legacy = legacyDirtyDrafts();
  dirtyDraftCache = await recoveryStore.read();
  for (const draft of legacy.reverse()) {
    const stored = dirtyDraftCache.find((item) => item.id === draft.id);
    if (!stored || stored.updatedAt < draft.updatedAt) dirtyDraftCache = await recoveryStore.put(draft);
  }
  if (legacy.length) localStorage.removeItem(dirtyDraftsStorageKey);
  renderFileList();
}

function dirtyDraftID() {
  const detail = activeFileEntry?.detail || metadata?.path || "";
  if (detail && detail !== "temporary upload") return detail;
  return [activeFileEntry?.name || metadata?.path || "untitled", documentId].filter(Boolean).join(":");
}

function dirtyDraftName() {
  const name = activeFileEntry?.name || fileNameFromPath(metadata?.path || "") || t("recovery.draftFile");
  return name.toLowerCase().endsWith(".csv") ? name : `${name}.csv`;
}

function dirtyDraftTarget() {
  return {
    documentId,
    id: dirtyDraftID(),
    name: dirtyDraftName(),
    detail: activeFileEntry?.detail || metadata?.path || "temporary upload",
    rowCount: sourceRowCount,
    columnCount: allColumns.length || columns.length,
    columns: (allColumns.length ? allColumns : columns).map((column) => column.sourceCol),
  };
}

function dirtyDraftTargetIsDirty(target) {
  return target.documentId === documentId
    ? dirty
    : Boolean(openFileTabs.find((tab) => tab.documentId === target.documentId)?.dirty);
}

function scheduleDirtyDraftSave(target = dirtyDraftTarget()) {
  if (!target.documentId || !target.id || !dirtyDraftTargetIsDirty(target)) return;
  dirtyDraftPending.set(target.documentId, target);
  if (dirtyDraftSaveTimer) window.clearTimeout(dirtyDraftSaveTimer);
  dirtyDraftSaveTimer = window.setTimeout(() => {
    dirtyDraftSaveTimer = 0;
    void saveDirtyDraft();
  }, 300);
}

async function saveDirtyDraft() {
  if (dirtyDraftSaveInFlight) return;
  dirtyDraftSaveInFlight = true;
  try {
    await dirtyDraftStoreReady;
    while (dirtyDraftPending.size) {
      const target = dirtyDraftPending.values().next().value;
      dirtyDraftPending.delete(target.documentId);
      if (!dirtyDraftTargetIsDirty(target)) continue;
      await saveDirtyDraftTarget(target);
    }
  } catch (error) {
    document.body.dataset.dirtyDraft = `failed:${error.message}`;
    status.textContent = tf("recovery.status.saveFailed", { message: error.message });
  } finally {
    dirtyDraftSaveInFlight = false;
  }
}

async function saveDirtyDraftTarget(target) {
  const version = dirtyDraftVersions.get(target.id) || 0;
  try {
    const response = await fetch("/api/export-view", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        documentId: target.documentId,
        columns: target.columns,
        format: "csv",
        fullDocument: true,
      }),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(errorFromResponseText(text));
    if (!dirtyDraftTargetIsDirty(target) || version !== (dirtyDraftVersions.get(target.id) || 0)) return;
    const bytes = new Blob([text]).size;
    if (bytes > dirtyDraftMaxBytes) {
      document.body.dataset.dirtyDraft = `too-large:${bytes}`;
      status.textContent = t("recovery.status.tooLarge");
      return;
    }
    const draft = {
      id: target.id,
      name: target.name,
      detail: target.detail,
      csv: text,
      rowCount: target.rowCount,
      columnCount: target.columnCount,
      updatedAt: Date.now(),
    };
    dirtyDraftCache = await recoveryStore.put(draft);
    document.body.dataset.dirtyDraft = `${draft.name}:${draft.rowCount}:${draft.columnCount}`;
  } catch (error) {
    document.body.dataset.dirtyDraft = `failed:${error.message}`;
    status.textContent = tf("recovery.status.saveFailed", { message: error.message });
  }
}

async function clearDirtyDraft(id = dirtyDraftID()) {
  if (!id) return;
  dirtyDraftVersions.set(id, (dirtyDraftVersions.get(id) || 0) + 1);
  for (const [key, target] of dirtyDraftPending) {
    if (target.id === id) dirtyDraftPending.delete(key);
  }
  try {
    await dirtyDraftStoreReady;
    dirtyDraftCache = await recoveryStore.remove(id);
    document.body.dataset.dirtyDraftCleared = id;
    return true;
  } catch {
    status.textContent = t("recovery.status.clearFailed");
    return false;
  }
}

async function discardDirtyDraft(id) {
  if (!await clearDirtyDraft(id)) return;
  renderFileList();
  status.textContent = t("recovery.status.discarded");
}

async function restoreDirtyDraft(id) {
  const draft = dirtyDrafts().find((item) => item.id === id);
  if (!draft) {
    status.textContent = t("recovery.status.notFound");
    renderFileList();
    return;
  }
  const file = new File([draft.csv], draft.name || t("recovery.draftFile"), { type: "text/csv" });
  await uploadAndOpen(file);
  await markRecoveredDraftDirty();
  await clearDirtyDraft(id);
  document.body.dataset.recoveryDraftRestored = `${draft.name}:${draft.rowCount ?? ""}:${draft.columnCount ?? ""}`;
  status.textContent = tf("recovery.status.restored", { name: draft.name });
}

async function markRecoveredDraftDirty() {
  if (!documentId || sourceRowCount <= 0 || columns.length === 0) return;
  const row = rowSource.get(0) ?? dataStartRow;
  const col = sourceColFor(0);
  const value = valueAt(0, 0);
  const response = await fetch("/api/edit", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ documentId, row, col, value }),
  });
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error ?? "recovery dirty mark failed");
  dirty = true;
  syncActiveFileEntryState();
  scheduleDirtyDraftSave();
}

async function openRecentFile(entry) {
  pathInput.value = entry.detail;
  try {
    await openPath(entry.detail);
  } catch (error) {
    removeRecentFile(entry.detail);
    renderFileList();
    status.textContent = tf("file.status.removedMissingRecent", { message: error.message });
  }
}

function fileNameFromPath(path) {
  return path.split(/[\\/]/).filter(Boolean).pop() || path;
}

function buildColumns(document) {
  const first = document.preview[0] ?? [];
  const hasHeader = document.metadata.dialect.hasHeader;
  const previewColumnCount = Math.max(...document.preview.map((record) => record.length), 1);
  const columnCount =
    Math.max(document.metadata.dialect.estimatedColumns || 0, previewColumnCount);
  return Array.from({ length: columnCount }, (_, index) => ({
    name: hasHeader && first[index] ? first[index] : `Column ${index + 1}`,
    nameTruncated: hasHeader && document.previewTruncated?.some(cell => cell.row === 0 && cell.column === index),
    sourceCol: index,
    width: Math.max(minColumnWidth, Math.min(240, String(first[index] ?? "").length * 9 + 64)),
    type: index === 0 ? "mixed" : "string",
  }));
}

function ensureSourceColumnsForEdits(edits) {
  if (!Array.isArray(edits) || edits.length === 0) return;
  const maxSourceCol = Math.max(-1, ...edits.map((edit) => Number.isInteger(edit.col) ? edit.col : -1));
  ensureSourceColumnCount(maxSourceCol + 1);
}

function ensureSourceColumnCount(count) {
  const maxSourceCol = count - 1;
  if (maxSourceCol < 0) return;
  if (metadata?.dialect) {
    metadata.dialect.estimatedColumns = Math.max(metadata.dialect.estimatedColumns || 0, maxSourceCol + 1);
  }
  let changed = false;
  const existing = new Set(allColumns.map((column) => column.sourceCol));
  for (let sourceCol = 0; sourceCol <= maxSourceCol; sourceCol++) {
    if (existing.has(sourceCol)) continue;
    allColumns.push({
      name: `Column ${sourceCol + 1}`,
      sourceCol,
      width: minColumnWidth,
      type: sourceCol === 0 ? "mixed" : "string",
    });
    existing.add(sourceCol);
    changed = true;
  }
  if (!changed) return;
  allColumns.sort((left, right) => left.sourceCol - right.sourceCol);
  applyHiddenColumns();
  document.body.dataset.extendedColumns = String(maxSourceCol + 1);
}

function ensureSourceRowsForEdits(edits) {
  if (!Array.isArray(edits) || edits.length === 0 || viewMapped) return;
  const maxSourceRow = Math.max(-1, ...edits.map((edit) => Number.isInteger(edit.row) ? edit.row : -1));
  const nextSourceRowCount = Math.max(sourceRowCount, maxSourceRow - dataStartRow + 1);
  if (nextSourceRowCount <= sourceRowCount) return;
  sourceRowCount = nextSourceRowCount;
  syncTotalRows();
  document.body.dataset.extendedRows = String(sourceRowCount);
}

function resetRowCache() {
  windowGeneration++;
  windowRequestController?.abort();
  windowRequestController = null;
  loadingWindow = false;
  rows = new Map();
  rowSource = new Map();
  windowStart = 0;
  windowEnd = 0;
  windowAvailableRows = 0;
}

function trimRowCache() {
  // The server owns edits. Keep the active window and inspector cell resident.
  for (const row of rows.keys()) {
    if (rows.size <= rowCacheLimit) break;
    if (row === selected.row || (row >= windowStart && row < windowEnd)) continue;
    rows.delete(row);
    rowSource.delete(row);
  }
}

async function maybeLoadWindow(row, waitForPending = false) {
  if (loadingWindow && !waitForPending) return;
  const id = documentId, generation = windowGeneration;
  // Selection must wait for an existing window before inspecting display values.
  while (loadingWindow) {
    await windowLoadPromise;
    if (id !== documentId || generation !== windowGeneration) return;
  }
  windowLoadPromise = loadRowWindow(row, waitForPending);
  return windowLoadPromise;
}

async function loadRowWindow(row, knownSearchMatch = false) {
  if (!documentId || loadingWindow || largeReadControl) return;
  if (largeRead?.state === "stale") return;
  // A search can publish a valid row before its index-progress notification arrives.
  if (row >= sourceRowCount && !(knownSearchMatch && largeRead)) return;
  const displayStart = Math.max(0, row - 20);
  if (row >= windowStart && row < windowEnd) {
    const nearWindowEnd = row >= windowEnd - 20;
    // Refill growing prefixes without repeatedly fetching byte-limited windows.
    const prefixGrew = largeRead && windowEnd - windowStart < windowSize && windowEnd < sourceRowCount &&
      windowAvailableRows < sourceRowCount;
    if (!prefixGrew && (!nearWindowEnd || windowEnd >= sourceRowCount || displayStart === windowStart)) return;
  }
  loadingWindow = true;
  const generation = windowGeneration;
  const requestedDocumentId = documentId;
  const indexGeneration = largeRead?.generation;
  const view = largeView;
  const controller = new AbortController();
  windowRequestController = controller;
  let loaded = false;
  const sourceStart = viewMapped ? displayStart : displayStart + dataStartRow;
  try {
    const indexQuery = indexGeneration ? `&generation=${indexGeneration}&display=true` : "";
    const response = view?.active
      ? await fetch("/api/view/window", { method: "POST", headers: { "Content-Type": "application/json" }, signal: controller.signal,
        body: JSON.stringify({ ...queryIdentity(view), start: displayStart, count: windowSize, display: true }) })
      : await fetch(`/api/window?id=${encodeURIComponent(requestedDocumentId)}&start=${sourceStart}&count=${windowSize}${indexQuery}`, { signal: controller.signal });
    const payload = await response.json();
    if (generation !== windowGeneration || requestedDocumentId !== documentId || controller !== windowRequestController) return;
    if (!response.ok) {
      if (payload.code === "source-stale" && largeRead) applyLargeReadStatus({ ...largeRead, state: "stale", availableRows: 0, totalRowsFinal: false });
      throw new Error(payload.error ?? "window load failed");
    }
    if (view?.active && (!sameQueryIdentity(view, largeView) || !sameQueryIdentity(view, payload.status))) return;
    if (indexGeneration && (indexGeneration !== largeRead?.generation || (payload.status?.generation ?? payload.generation) !== indexGeneration)) return;
    payload.rows.forEach((record, index) => {
      const sourceRow = payload.sourceRows?.[index] ?? payload.start + index;
      const displayRow = viewMapped ? payload.start + index : sourceRow - dataStartRow;
      rows.delete(displayRow);
      rows.set(displayRow, cacheDisplayRecord(record, payload.truncatedCells, index));
      rowSource.set(displayRow, sourceRow);
    });
    windowStart = displayStart;
    windowEnd = displayStart + payload.rows.length;
    trimRowCache();
    const nextRowCount = viewMapped ? payload.totalRows : Math.max(0, payload.totalRows - dataStartRow);
    windowAvailableRows = nextRowCount;
    sourceRowCount = largeRead ? Math.max(sourceRowCount, nextRowCount) : nextRowCount;
    if (largeRead && payload.pending && row >= nextRowCount) {
      setLargeReadRangeNote(row);
      syncLargeReadUI();
    }
    syncTotalRows();
    loaded = true;
  } catch (error) {
    if (error.name !== "AbortError" && controller === windowRequestController) {
      status.textContent = tf("window.status.loadFailed", { message: error.message });
    }
  } finally {
    if (controller === windowRequestController) {
      loadingWindow = false;
      windowRequestController = null;
      if (loaded) draw();
    }
  }
}

function currentLargeFind(job) {
  return largeFindJobs.get(job.id) === job && job.id === documentId && job.generation === largeRead?.generation &&
    (job.search.scope === "source" || !job.identity || job.identity.viewVersion === largeView?.viewVersion);
}

function stopLargeFindJob(id, cancel = true) {
  const job = largeFindJobs.get(id);
  if (!job) return;
  job.cancelOnLateStart = cancel;
  largeFindJobs.delete(id);
  clearTimeout(job.timer);
  job.controller.abort();
  let cancelled;
  if (cancel && job.identity) {
    // Consume the bounded acknowledgement so the keepalive request reaches EOF.
    cancelled = fetch("/api/search/cancel", { method: "POST", keepalive: true, headers: { "Content-Type": "application/json" },
      body: JSON.stringify(job.identity) }).then(response => response.text()).catch(() => {});
  }
  if (id === documentId) { cancelFindButton.hidden = true; cancelFindButton.disabled = true; }
  return cancelled;
}

async function requestLargeFind(job, operation, body) {
  const response = await fetch(`/api/search/${operation}`, { method: "POST", headers: { "Content-Type": "application/json" },
    signal: operation === "start" ? undefined : job.controller.signal, body: JSON.stringify(body) });
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error || "search request failed");
  const identity = payload.status || payload;
  if (job.identity && ["documentId", "generation", "worksheet", "viewVersion", "jobId"].some(key => (identity[key] ?? "") !== (job.identity[key] ?? ""))) {
    throw new Error("search identity changed");
  }
  return payload;
}

async function startLargeFind(job, options) {
  const previous = largeFindStarts.get(job.id);
  const pending = (async () => {
    await previous?.catch(() => {});
    if (largeFindJobs.get(job.id) !== job) throw new DOMException("Search superseded", "AbortError");
    const started = await requestLargeFind(job, "start", { documentId: job.id, generation: job.generation, options });
    job.identity = { documentId: started.documentId, generation: started.generation, worksheet: started.worksheet,
      viewVersion: started.viewVersion, jobId: started.jobId };
    if (largeFindJobs.get(job.id) !== job) {
      // Keep the start response long enough to retire a job abandoned in flight.
      // A completed view change or close already retired its server-side job.
      if (job.cancelOnLateStart !== false) {
        await fetch("/api/search/cancel", { method: "POST", keepalive: true, headers: { "Content-Type": "application/json" },
          body: JSON.stringify(job.identity) }).then(response => response.text());
      }
      throw new DOMException("Search superseded", "AbortError");
    }
    return started;
  })();
  largeFindStarts.set(job.id, pending);
  try { return await pending; }
  finally { if (largeFindStarts.get(job.id) === pending) largeFindStarts.delete(job.id); }
}

function applyLargeFindStatus(job, next) {
  if (!acceptLargeSearchProgress(job.status, next)) return;
  if (!job.status || job.status.state === "running") job.findState.elapsedMs = performance.now() - job.started;
  job.status = next;
  job.findState.total = next.matches;
  job.findState.totalFinal = next.totalFinal;
  job.findState.truncated = next.matches > job.findState.offset + job.findState.matches.length;
  if (!currentLargeFind(job)) return;
  findState = job.findState;
  document.body.dataset.largeFindState = next.state;
  document.body.dataset.largeFindMatches = String(next.matches);
  document.body.dataset.largeFindFinal = String(next.totalFinal);
  document.body.dataset.largeFindPhase = next.phase || "scanning";
  document.body.dataset.largeFindSourceRows = String(next.sourceRowsScanned || 0);
  document.body.dataset.findStreamed = "true";
  document.body.dataset.findProgress = next.state;
  document.body.dataset.findElapsedMs = String(Math.round(job.findState.elapsedMs));
  cancelFindButton.hidden = next.state !== "running";
  cancelFindButton.disabled = job.cancelRequested || next.state !== "running";
  updateFindMatchCount();
  if (next.state === "running") {
    const key = next.phase === "scanning-source" ? "find.status.sourceScan" : next.phase === "ordering" ? "find.status.ordering"
      : next.phase === "queued" ? "find.status.queued" : "find.status.partial";
    status.textContent = tf(key, { query: job.search.query, matches: formatCount(next.matches),
      rows: formatCount(next.phase === "scanning-source" ? next.sourceRowsScanned : next.processedRows) });
  } else if (next.state === "failed" || next.state === "stale") {
    status.textContent = tf("find.status.failed", { message: next.error || next.state });
  } else if (next.state === "cancelled") {
    status.textContent = tf("find.status.canceledElapsed", { seconds: formatElapsedSeconds(job.findState.elapsedMs) });
  } else if (!next.matches) {
    status.textContent = tf("find.status.noMatchesTimed", { query: job.search.query, seconds: formatElapsedSeconds(job.findState.elapsedMs) });
  } else {
    status.textContent = tf("find.status.complete", { query: job.search.query, matches: formatCount(next.matches),
      seconds: formatElapsedSeconds(job.findState.elapsedMs) });
  }
}

async function loadLargeFindPage(job, ordinal, select = true) {
  const version = job.pageVersion = (job.pageVersion || 0) + 1;
  const offset = Math.floor(Math.max(0, ordinal) / findPageSize) * findPageSize;
  const activation = documentActivationVersion;
  const payload = await requestLargeFind(job, "page", { ...job.identity, offset, limit: findPageSize });
  if (largeFindJobs.get(job.id) !== job || job.pageVersion !== version) return;
  job.findState.matches = payload.matches;
  job.findState.offset = payload.offset;
  job.findState.index = Math.max(0, Math.min(payload.matches.length - 1, ordinal - offset));
  applyLargeFindStatus(job, payload.status);
  if (currentLargeFind(job) && activation === documentActivationVersion && select && payload.matches.length) {
    await selectFindMatch(payload.matches[job.findState.index], job.search.query);
  }
}

async function pollLargeFind(job) {
  if (largeFindJobs.get(job.id) !== job || job.polling) return;
  job.polling = true;
  try {
    const next = await requestLargeFind(job, "status", job.identity);
    if (largeFindJobs.get(job.id) !== job) return;
    applyLargeFindStatus(job, next);
    if (!job.findState.matches.length && next.matches > 0) await loadLargeFindPage(job, 0);
  } catch (error) {
    if (error.name !== "AbortError" && largeFindJobs.get(job.id) === job) {
      applyLargeFindStatus(job, { ...job.status, state: "failed", totalFinal: false, error: error.message });
      void requestLargeFind(job, "cancel", job.identity).catch(() => {});
    }
  } finally {
    job.polling = false;
    if (largeFindJobs.get(job.id) === job && job.status?.state === "running" && !job.cancelRequested) {
      job.timer = setTimeout(() => void pollLargeFind(job), 200);
    }
  }
}

async function cancelLargeFindJob(job) {
  job.cancelRequested = true;
  clearTimeout(job.timer);
  if (currentLargeFind(job)) cancelFindButton.disabled = true;
  if (!job.identity) return;
  try {
    const cancelled = await requestLargeFind(job, "cancel", job.identity);
    if (largeFindJobs.get(job.id) === job) applyLargeFindStatus(job, cancelled);
  } catch (error) {
    if (currentLargeFind(job) && error.name !== "AbortError") status.textContent = tf("find.status.failed", { message: error.message });
  }
}

async function runLargeFind(direction, forceRefresh) {
  const search = parseSearchQuery(commandInput.value);
  if (!search.query) { invalidateFindState(); status.textContent = t("find.status.enterQuery"); return; }
  const key = findCriteriaKey(search);
  let job = largeFindJobs.get(documentId);
  if (!job || forceRefresh || job.key !== key || job.generation !== largeRead.generation) {
    const column = selectedFindColumn(search);
    const cells = search.inSelection && column === undefined ? selectedCellsForSearch(10000) : [];
    if (cells == null) return;
    stopLargeFindJob(documentId);
    clearFindSourcePreview();
    const state = { ...emptyFindState(), key, criteriaKey: key, search: findCriteriaKeyObject(search), scopeCells: cells, scopeColumn: column, streamed: true, totalFinal: false };
    job = { id: documentId, generation: largeRead.generation, key, search, input: commandInput.value, findState: state,
      controller: new AbortController(), timer: 0, started: performance.now(), identity: null, status: null, polling: false, cancelRequested: false };
    largeFindJobs.set(documentId, job);
    findState = state;
    applyLargeFindStatus(job, { state: "running", processedRows: 0, matches: 0, totalFinal: false });
    try {
      const started = await startLargeFind(job,
        { query: search.query, scope: search.scope, regex: search.regex, caseSensitive: search.caseSensitive, wholeCell: search.wholeCell, column, cells });
      if (largeFindJobs.get(job.id) !== job) return;
      applyLargeFindStatus(job, started);
      if (job.cancelRequested) { await cancelLargeFindJob(job); return; }
      await pollLargeFind(job);
    } catch (error) {
      if (largeFindJobs.get(job.id) === job && error.name !== "AbortError") {
        applyLargeFindStatus(job, { state: "failed", matches: 0, totalFinal: false, error: error.message });
      }
    }
    return;
  }
  if (!job.identity || !job.status?.matches) return;
  let ordinal = job.findState.offset + job.findState.index + direction;
  if (ordinal < 0 || ordinal >= job.status.matches) {
    if (!job.status.totalFinal) { applyLargeFindStatus(job, job.status); return; }
    ordinal = ordinal < 0 ? job.status.matches - 1 : 0;
  }
  try { await loadLargeFindPage(job, ordinal); }
  catch (error) { if (currentLargeFind(job) && error.name !== "AbortError") status.textContent = tf("find.status.failed", { message: error.message }); }
}

async function findCurrentQuery() {
  await runFind(0, true);
}

function startFindProgress(query) {
  if (activeFindController) activeFindController.abort();
  activeFindController = new AbortController();
  if (findProgressTimer) window.clearInterval(findProgressTimer);
  findProgressStartedAt = performance.now();
  findProgressQuery = query;
  cancelFindButton.hidden = false;
  cancelFindButton.disabled = false;
  findButton.disabled = true;
  findPrevButton.disabled = true;
  findNextButton.disabled = true;
  document.body.dataset.findProgress = "running";
  document.body.dataset.findElapsedMs = "0";
  updateFindProgressStatus();
  findProgressTimer = window.setInterval(updateFindProgressStatus, 250);
  return activeFindController;
}

function updateFindProgressStatus() {
  const elapsed = findElapsedMs();
  document.body.dataset.findElapsedMs = String(Math.round(elapsed));
  status.textContent = tf("find.status.runningElapsed", {
    query: findProgressQuery,
    seconds: formatElapsedSeconds(elapsed),
  });
}

function findElapsedMs() {
  return findProgressStartedAt ? Math.max(0, performance.now() - findProgressStartedAt) : 0;
}

function stopFindProgressTimer() {
  if (findProgressTimer) {
    window.clearInterval(findProgressTimer);
    findProgressTimer = 0;
  }
  const elapsed = findElapsedMs();
  document.body.dataset.findElapsedMs = String(Math.round(elapsed));
  return elapsed;
}

function finishFindProgress(controller) {
  if (activeFindController !== controller) return;
  stopFindProgressTimer();
  activeFindController = null;
  cancelFindButton.hidden = true;
  cancelFindButton.disabled = true;
  findButton.disabled = false;
  findPrevButton.disabled = false;
  findNextButton.disabled = false;
  if (document.body.dataset.findProgress === "running") {
    document.body.dataset.findProgress = "idle";
  }
}

function cancelFindRequest() {
  if (largeRead && largeFindJobs.has(documentId)) { void cancelLargeFindJob(largeFindJobs.get(documentId)); return; }
  if (!activeFindController) return;
  activeFindController.abort();
  const elapsed = stopFindProgressTimer();
  activeFindController = null;
  cancelFindButton.hidden = true;
  cancelFindButton.disabled = true;
  findButton.disabled = false;
  findPrevButton.disabled = false;
  findNextButton.disabled = false;
  document.body.dataset.findProgress = "canceled";
  status.textContent = tf("find.status.canceledElapsed", { seconds: formatElapsedSeconds(elapsed) });
}

async function focusFindInput(options = {}) {
  if (!documentId) return;
  const seeded = applyFindSeed(options.target ?? document.activeElement);
  workbench.showFind();
  commandInput.focus();
  commandInput.select();
  if ((options.run || seeded) && commandInput.value.trim()) {
    await findCurrentQuery();
  }
}

function applyFindSeed(target) {
  const seed = findSeedFromSelection(target);
  if (!seed) {
    document.body.dataset.findSeed = "";
    return false;
  }
  commandInput.value = seed.value;
  document.body.dataset.findSeed = `${seed.source}:${String(seed.value).replace(/\s+/g, " ").slice(0, 80)}`;
  invalidateFindState();
  return true;
}

function findSeedFromSelection(target) {
  const selectedText = editableSelectedText(target);
  if (selectedText && target !== commandInput) {
    return {
      source: target === editor
        ? "cell-editor"
        : target === cellValueInput
          ? "cell-panel"
          : target === cellValueDialogInput
            ? "cell-dialog"
            : "text-selection",
      value: selectedText,
    };
  }
  if (commandInput.value.trim()) return null;
  if (selectionCellCount() !== 1 || aggregateRowAt(selected.row)) return null;
  if (cellDisplayTruncated(selected.row, selected.col)) return null;
  const value = String(valueAt(selected.row, selected.col) ?? "");
  return value ? { source: "cell", value } : null;
}

function editableSelectedText(target) {
  if (!(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) return "";
  if (target.type && ["button", "checkbox", "file", "radio"].includes(target.type)) return "";
  try {
    const start = target.selectionStart;
    const end = target.selectionEnd;
    if (!Number.isInteger(start) || !Number.isInteger(end) || end <= start) return "";
    return target.value.slice(start, end);
  } catch {
    return "";
  }
}

function searchQueryOrSeed(target, emptyMessage) {
  let search = parseSearchQuery(commandInput.value);
  if (search.query) return search;
  if (!applyFindSeed(target ?? document.activeElement)) {
    status.textContent = emptyMessage;
    return null;
  }
  search = parseSearchQuery(commandInput.value);
  return search.query ? search : null;
}

async function findNextMatch(direction) {
  if (!documentId) return;
  await runFind(direction, false);
}

async function runFind(direction, forceRefresh) {
  if (largeRead) return runLargeFind(direction, forceRefresh);
  if (!ensureWholeDocumentAccess()) return;
  if (!documentId) return;
  const search = parseSearchQuery(commandInput.value);
  const query = search.query;
  if (!query) {
    status.textContent = t("find.status.enterQuery");
    findState = emptyFindState();
    updateFindMatchCount();
    return;
  }
  const key = findKey(search);
  const criteriaKey = findCriteriaKey(search);
  const sameSelectionScope =
    search.inSelection &&
    !forceRefresh &&
    findState.criteriaKey === criteriaKey &&
    (Number.isInteger(findState.scopeColumn) || findState.scopeCells.length > 0);
  const stateKey = sameSelectionScope ? findState.key : key;
  const refreshed = forceRefresh || (!sameSelectionScope && findState.key !== key) || findState.matches.length === 0;
  if (refreshed) {
    const ok = await refreshFindState(search, stateKey, { offset: 0, index: 0 });
    if (!ok) return;
  }
  if (findState.matches.length === 0) {
    status.textContent = tf("find.status.noMatchesTimed", {
      query,
      seconds: formatElapsedSeconds(findState.elapsedMs),
    });
    updateFindMatchCount();
    return;
  }
  if (direction !== 0 && (!refreshed || direction < 0)) {
    const paged = await advanceFindState(search, stateKey, direction);
    if (!paged) return;
  }
  await selectFindMatch(findState.matches[findState.index], search.query);
}

async function advanceFindState(search, key, direction) {
  const nextIndex = findState.index + direction;
  if (nextIndex >= 0 && nextIndex < findState.matches.length) {
    findState.index = nextIndex;
    return true;
  }
  if (direction > 0) {
    const nextOffset = findState.offset + findState.matches.length;
    return refreshFindState(search, key, {
      offset: nextOffset < findState.total ? nextOffset : 0,
      index: 0,
      scopeCells: findState.scopeCells,
      scopeColumn: findState.scopeColumn,
    });
  }
  const lastPageOffset = findState.total > 0
    ? Math.floor((findState.total - 1) / findState.limit) * findState.limit
    : 0;
  const previousOffset = findState.offset > 0
    ? Math.max(0, findState.offset - findState.limit)
    : lastPageOffset;
  return refreshFindState(search, key, {
    offset: previousOffset,
    index: -1,
    scopeCells: findState.scopeCells,
    scopeColumn: findState.scopeColumn,
  });
}

async function refreshFindState(search, key, options = {}) {
  clearFindSourcePreview();
  const activation = documentActivationVersion, id = documentId, viewVersion = searchViewVersion;
  const offset = Math.max(0, options.offset ?? 0);
  const column = options.scopeCells !== undefined ? options.scopeColumn : selectedFindColumn(search);
  const cells = options.scopeCells ?? (search.inSelection && column === undefined ? selectedCellsForSearch() : []);
  if (cells == null) return false;
  const controller = startFindProgress(search.query);
  let payload = null;
  let elapsed = 0;
  try {
    const response = await fetch("/api/find", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({
        documentId,
        query: search.query,
        scope: search.scope,
        regex: search.regex,
        caseSensitive: search.caseSensitive,
        wholeCell: search.wholeCell,
        column,
        cells,
        limit: findPageSize,
        offset,
      }),
    });
    payload = await response.json();
    if (activation !== documentActivationVersion || id !== documentId || activeFindController !== controller ||
      (search.scope !== "source" && viewVersion !== searchViewVersion)) return false;
    if (!response.ok) {
      stopFindProgressTimer();
      status.textContent = tf("find.status.failed", { message: payload.error ?? "unknown error" });
      return false;
    }
    elapsed = stopFindProgressTimer();
    document.body.dataset.findStreamed = String(Boolean(payload.streamed));
  } catch (error) {
    if (activation !== documentActivationVersion || id !== documentId || activeFindController !== controller) return false;
    if (error.name === "AbortError") {
      if (!activeFindController || activeFindController === controller) {
        const canceledElapsed = stopFindProgressTimer();
        document.body.dataset.findProgress = "canceled";
        status.textContent = tf("find.status.canceledElapsed", { seconds: formatElapsedSeconds(canceledElapsed) });
      }
      return false;
    }
    stopFindProgressTimer();
    status.textContent = tf("find.status.failed", { message: error.message });
    return false;
  } finally {
    finishFindProgress(controller);
  }
  findState = {
    key,
    criteriaKey: findCriteriaKey(search),
    search: findCriteriaKeyObject(search),
    matches: payload.matches ?? [],
    total: payload.total ?? payload.matches?.length ?? 0,
    offset: payload.offset ?? offset,
    limit: findPageSize,
    truncated: Boolean(payload.truncated),
    index: 0,
    scopeCells: cells,
    scopeColumn: column,
    elapsedMs: elapsed,
    streamed: Boolean(payload.streamed),
  };
  if (options.index === -1) {
    findState.index = Math.max(0, findState.matches.length - 1);
  } else {
    findState.index = Math.max(0, Math.min(findState.matches.length - 1, options.index ?? 0));
  }
  updateFindMatchCount();
  updateFindHighlightDataset();
  return true;
}

function clearFindSourcePreview() {
  findPreviewController?.abort();
  findPreviewController = null;
  findSourcePreview.hidden = true;
  findSourceValue.replaceChildren();
}

async function showFindSourcePreview(match) {
  clearFindSourcePreview();
  const state = findState, id = documentId, activation = documentActivationVersion;
  const generation = largeRead?.generation, job = largeFindJobs.get(id);
  const viewVersion = searchViewVersion;
  const controller = findPreviewController = new AbortController();
  const current = () => findPreviewController === controller && findState === state && state.matches[state.index] === match &&
    documentId === id && activation === documentActivationVersion && viewVersion === searchViewVersion && !largeReadControl && largeRead?.state !== "stale" &&
    generation === largeRead?.generation && (!generation || largeFindJobs.get(id) === job);
  findSourceCoordinate.textContent = tf("find.sourceCoordinate", { row: formatCount(match.row + 1), column: formatCount(match.col + 1) });
  findSourcePreview.hidden = false;
  findRevealButton.hidden = !(viewMapped && state.search?.scope === "source");
  findRevealButton.disabled = true;
  try {
    let value = match.value;
    let excerptOffset = 0, excerptMore = false;
    if (largeRead) {
      const firstRange = rawServerMatchRanges(match).find(range => Number.isInteger(range?.start) && range.start >= 0);
      const response = await fetch("/api/cell/page", { method: "POST", headers: { "Content-Type": "application/json" }, signal: controller.signal,
        body: JSON.stringify({ documentId: id, generation, row: match.row, column: match.col,
          offset: Math.max(0, (firstRange?.start || 0) - 60), limit: 512 }) });
      const payload = await response.json();
      if (!current()) return false;
      if (!response.ok) throw new Error(payload.error || "source row unavailable");
      if (payload.documentId !== id || payload.generation !== generation || payload.row !== match.row || payload.column !== match.col ||
          !Number.isInteger(payload.offset) || !Number.isInteger(payload.nextOffset) || payload.offset < 0 ||
          typeof payload.value !== "string" || payload.nextOffset - payload.offset !== payload.value.length) throw new Error("source cell unavailable");
      value = payload.value;
      excerptOffset = payload.offset;
      excerptMore = payload.more;
    }
    if (!current()) return false;
    value = String(value ?? "");
    const excerptMatch = largeRead ? { ranges: rawServerMatchRanges(match).filter(Boolean).map(range => ({
      start: Math.max(0, range.start - excerptOffset), end: Math.min(value.length, range.end - excerptOffset),
    })) } : match;
    const ranges = normalizeServerFindRanges(value, excerptMatch);
    let start = Math.max(0, (ranges[0]?.start || 0) - 60);
    let end = Math.min(value.length, start + 240);
    if (start && /[\uDC00-\uDFFF]/.test(value[start])) start--;
    if (end < value.length && /[\uDC00-\uDFFF]/.test(value[end])) end--;
    if (start || excerptOffset) findSourceValue.append("...");
    let cursor = start;
    for (const range of ranges) {
      const from = Math.max(cursor, range.start), to = Math.min(end, range.end);
      if (from >= to) continue;
      findSourceValue.append(value.slice(cursor, from));
      const highlight = document.createElement("mark");
      highlight.textContent = value.slice(from, to);
      findSourceValue.append(highlight);
      cursor = to;
    }
    findSourceValue.append(value.slice(cursor, end), end < value.length || excerptMore ? "..." : "");
    findRevealButton.disabled = false;
    return true;
  } catch (error) {
    if (current() && error.name !== "AbortError") findSourceValue.textContent = tf("find.status.failed", { message: error.message });
    return false;
  }
}

async function revealFindSourceMatch() {
  const state = findState, match = state.matches[state.index], id = documentId, activation = documentActivationVersion;
  if (!match || state.search?.scope !== "source" || !viewMapped) return;
  findRevealButton.disabled = true;
  try {
    await clearView();
    if (id !== documentId || activation !== documentActivationVersion || findState !== state || state.matches[state.index] !== match || viewMapped) return;
    await selectFindMatch(match, state.search.query);
  } catch (error) {
    if (id === documentId && activation === documentActivationVersion) status.textContent = tf("find.status.failed", { message: error.message });
  } finally {
    if (findState === state) findRevealButton.disabled = false;
  }
}

function searchViewChanged() {
  searchViewVersion++;
  if (findState.search?.scope !== "source") {
    invalidateFindState();
  } else {
    clearFindSourcePreview();
    queueMicrotask(() => {
      if (findState.search?.scope === "source" && findState.matches.length) {
        void selectFindMatch(findState.matches[findState.index], findState.search.query);
      }
    });
  }
}

async function selectFindMatch(match, query) {
  const activation = documentActivationVersion;
  const targetId = documentId;
  const view = largeView;
  const state = findState, viewVersion = searchViewVersion;
  if (viewMapped && findState.search?.scope === "source") {
    if (!await showFindSourcePreview(match)) return;
    updateFindMatchCount();
    updateFindHighlightDataset();
    draw();
    return;
  }
  clearFindSourcePreview();
  if (activation !== documentActivationVersion || targetId !== documentId) return;
  if (viewMapped && !Number.isInteger(match.viewRow)) return;
  const displayRow = viewMapped ? match.viewRow : Math.max(0, match.row - dataStartRow);
  if (largeRead && hiddenSourceColumns.delete(match.col)) {
    applyHiddenColumns();
    saveHiddenColumnsState();
  }
  const visibleCol = Math.max(0, visibleColForSource(match.col));
  const matchSelection = { row: displayRow, col: visibleCol };
  selected = matchSelection;
  selectionAnchor = { ...selected };
  scrollRangeIntoView({ startRow: displayRow, startCol: visibleCol });
  wheelRemainderY = 0;
  await maybeLoadWindow(displayRow, true);
  if (activation !== documentActivationVersion || targetId !== documentId || selected !== matchSelection || state !== findState || state.matches[state.index] !== match ||
    viewVersion !== searchViewVersion || (view && !sameQueryIdentity(view, largeView))) return;
  if (largeRead && rawServerMatchRanges(match).some(range => range.end > String(rows.get(displayRow)?.[match.col] ?? "").length)) {
    if (!await showFindSourcePreview(match) || selected !== matchSelection) return;
  }
  // Loading may grow the row count; a match fragment may shrink the viewport.
  syncCanvasSize();
  scrollRangeIntoView({ startRow: displayRow, startCol: visibleCol });
  draw();
  updateFindMatchCount();
  updateFindHighlightDataset();
  const ordinal = findState.offset + findState.index + 1;
  const total = findState.total;
  const pageStart = findState.matches.length ? findState.offset + 1 : 0;
  const pageEnd = findState.offset + findState.matches.length;
  const loadedNote = findState.truncated || findState.offset > 0
    ? tf("find.status.page", { start: formatCount(pageStart), end: formatCount(pageEnd) })
    : "";
  status.textContent = tf("find.status.foundTimed", {
    current: formatCount(ordinal),
    total: formatCount(total) + (findState.totalFinal === false ? "+" : ""),
    query,
    row: formatCount(displayRow + 1),
    column: formatCount(match.col + 1),
    page: loadedNote,
    seconds: formatElapsedSeconds(findState.elapsedMs),
  });
}

async function replaceCurrentQuery(all, options = {}) {
  if (!documentId) return;
  if (!ensureEditable("Replace")) return;
  const search = searchQueryOrSeed(options.target, t("replace.status.enterQuery"));
  if (!search) return;
  const query = search.query;
  const cells = replaceScopeCells(search, all);
  if (cells == null) return;
  const response = await fetch("/api/replace", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      documentId,
      query,
      replacement: replaceInput.value,
      scope: search.scope,
      regex: search.regex,
      caseSensitive: search.caseSensitive,
      wholeCell: search.wholeCell,
      column: columnForReplaceScope(search),
      cells,
      all,
    }),
  });
  const payload = await response.json();
  if (!response.ok) {
    status.textContent = tf("replace.status.failed", { message: payload.error ?? "unknown error" });
    return;
  }
  if (!payload.count) {
    status.textContent = tf("replace.status.noReplacements", { query });
    return;
  }
  dirty = payload.dirty ?? true;
  profileData = null;
  const first = payload.changes?.[0];
  document.body.dataset.replaceRanges = (payload.changes ?? [])
    .flatMap((change) => formatServerMatchRanges(change))
    .join(",");
  document.body.dataset.replaceChange = first
    ? replaceChangePreview(first)
    : String(payload.count);
  invalidateEditedSortReplay(payload.changes ?? []);
  invalidateFindState();
  resetRowCache();
  windowStart = 0;
  windowEnd = 0;
  if (first && (!viewMapped || Number.isInteger(first.viewRow))) {
    const displayRow = viewMapped ? first.viewRow : Math.max(0, first.row - dataStartRow);
    selected = { row: displayRow, col: first.col };
    selectionAnchor = { ...selected };
    scrollY = Math.max(0, displayRow * rowHeight - rowHeight * 2);
    wheelRemainderY = 0;
    await maybeLoadWindow(displayRow);
  }
  draw();
  status.textContent = all
    ? tf("replace.status.replacedCells", { count: formatCount(payload.count) })
    : document.body.dataset.replaceScope.startsWith("current:")
      ? t("replace.status.replacedCurrent")
      : t("replace.status.replacedOne");
  clearReplacePreview();
}

function replaceChangePreview(change) {
  if (!change || typeof change !== "object") return "";
  const displayRow = viewMapped ? change.viewRow : Math.max(0, change.row - dataStartRow);
  const visibleCol = visibleColForSource(change.col);
  const before = visibleCol >= 0 && Number.isInteger(displayRow) ? valueAt(displayRow, visibleCol) : "";
  return `${change.row}:${change.col}:${before}->${change.value ?? ""}`;
}

function replaceScopeCells(search, all) {
  if (all) {
    document.body.dataset.replaceScope = search.inSelection ? "selection" : "all";
    return search.inSelection ? cellsForReplaceScope(search) : [];
  }
  const active = activeFindMatchCell(search);
  if (active) {
    document.body.dataset.replaceScope = `current:${active.row}:${active.col}`;
    return [active];
  }
  document.body.dataset.replaceScope = search.inSelection ? "selection-first" : "first";
  return search.inSelection ? cellsForReplaceScope(search) : [];
}

function activeFindMatchCell(search) {
  if (!findState.matches.length || findState.criteriaKey !== findCriteriaKey(search)) return null;
  const match = findState.matches[findState.index];
  if (!match || !Number.isInteger(match.row) || !Number.isInteger(match.col)) return null;
  return { row: match.row, col: match.col };
}

async function previewReplace(options = {}) {
  if (!documentId) return;
  const search = searchQueryOrSeed(options.target, t("replace.status.enterPreviewQuery"));
  if (!search) return;
  const query = search.query;
  const cells = search.inSelection ? cellsForReplaceScope(search) : [];
  if (cells == null) return;
  const response = await fetch("/api/replace", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      documentId,
      query,
      replacement: replaceInput.value,
      scope: search.scope,
      regex: search.regex,
      caseSensitive: search.caseSensitive,
      wholeCell: search.wholeCell,
      column: columnForReplaceScope(search),
      cells,
      all: true,
      preview: true,
    }),
  });
  const payload = await response.json();
  if (!response.ok) {
    status.textContent = tf("replace.status.previewFailed", { message: payload.error ?? "unknown error" });
    return;
  }
  if (!payload.count) {
    clearReplacePreview();
    status.textContent = tf("replace.status.noReplacements", { query });
    return;
  }
  const first = payload.changes?.[0];
  const sourceOnly = viewMapped && first && !Number.isInteger(first.viewRow);
  if (first && !search.inSelection && (!viewMapped || Number.isInteger(first.viewRow))) {
    const displayRow = viewMapped ? first.viewRow : Math.max(0, first.row - dataStartRow);
    const visibleCol = Math.max(0, visibleColForSource(first.col));
    selected = { row: displayRow, col: visibleCol };
    selectionAnchor = { ...selected };
    scrollY = Math.max(0, displayRow * rowHeight - rowHeight * 2);
    wheelRemainderY = 0;
    await maybeLoadWindow(displayRow);
  }
  draw();
  const firstVisibleCol = first ? visibleColForSource(first.col) : -1;
  const before = first && firstVisibleCol >= 0 && !sourceOnly
    ? valueAt(viewMapped ? first.viewRow : Math.max(0, first.row - dataStartRow), firstVisibleCol)
    : "";
  const after = first?.value ?? "";
  const rowLabel = first
    ? tf("replace.status.previewFirst", {
        row: formatCount(Math.max(0, first.row - dataStartRow) + 1),
        column: formatCount(first.col + 1),
      })
    : "";
  document.body.dataset.replacePreviewCount = String(payload.count);
  document.body.dataset.replacePreview = first
    ? `${first.row}:${first.col}:${before}->${after}`
    : String(payload.count);
  document.body.dataset.replacePreviewRanges = (payload.changes ?? [])
    .flatMap((change) => formatServerMatchRanges(change))
    .join(",");
  const previewValues = {
    count: formatCount(payload.count),
    row: formatCount((first?.row ?? 0) + 1),
    column: formatCount((first?.col ?? 0) + 1),
    rowLabel,
    before: truncateMenuValue(before),
    after: truncateMenuValue(after),
  };
  status.textContent = sourceOnly ? tf("replace.status.previewOutsideView", previewValues) : tf("replace.status.preview", previewValues);
}

function clearReplacePreview() {
  document.body.dataset.replacePreview = "";
  document.body.dataset.replacePreviewCount = "";
  document.body.dataset.replacePreviewRanges = "";
}

function parseSearchQuery(raw) {
  const trimmed = raw.trim();
  const match = trimmed.match(/^\/(.+)\/([i]*)$/);
  const query = match ? match[1] : trimmed;
  const slashRegex = Boolean(match);
  const regex = findRegex || slashRegex;
  const caseSensitive = findCaseSensitive || (slashRegex && !match[2].includes("i"));
  return { query, scope: findScopeSelect.value, regex, caseSensitive, wholeCell: findWholeCell, inSelection: findInSelection };
}

function findKey(search) {
  return JSON.stringify({
    ...findCriteriaKeyObject(search),
    inSelection: search.inSelection,
    selection: search.inSelection ? selectedSearchScopeKey() : "",
  });
}

function findCriteriaKey(search) {
  return JSON.stringify(findCriteriaKeyObject(search));
}

function findCriteriaKeyObject(search) {
  return {
    documentId,
    query: search.query,
    scope: search.scope,
    regex: search.regex,
    caseSensitive: search.caseSensitive,
    wholeCell: search.wholeCell,
  };
}

function selectedFindColumn(search) {
  if (!search.inSelection) return undefined;
  // Whole-column scope must not depend on which mapped rows are cached.
  const ranges = activeSelectionRanges();
  return ranges.length === 1 && ranges[0].startCol === ranges[0].endCol &&
    ranges[0].startRow === 0 && ranges[0].endRow >= sourceRowCount - 1
    ? sourceColFor(ranges[0].startCol) : undefined;
}

function columnForReplaceScope(search) {
  if (!search.inSelection) return undefined;
  if (findState.criteriaKey === findCriteriaKey(search) &&
      (Number.isInteger(findState.scopeColumn) || findState.scopeCells.length > 0)) return findState.scopeColumn;
  return selectedFindColumn(search);
}

function cellsForReplaceScope(search) {
  if (columnForReplaceScope(search) !== undefined) return [];
  if (
    findState.criteriaKey === findCriteriaKey(search) &&
    Array.isArray(findState.scopeCells) &&
    findState.scopeCells.length > 0
  ) {
    return findState.scopeCells;
  }
  return selectedCellsForSearch();
}

function selectedCellsForSearch(maxCells = 100_000) {
  const count = selectionCellCount();
  if (count <= 1 && !findInSelection) return [];
  if (count === 0) return [];
  if (count > maxCells) {
    status.textContent = tf("find.status.selectionLimit", { count: formatCount(count), limit: formatCount(maxCells) });
    return null;
  }
  const cells = [];
  for (const range of activeSelectionRanges()) {
    for (let row = range.startRow; row <= range.endRow; row++) {
      const sourceRow = rowSource.get(row);
      if (viewMapped && sourceRow == null) {
        status.textContent = t("find.status.loadSelection");
        return null;
      }
      const recordRow = sourceRow ?? row + dataStartRow;
      for (let col = range.startCol; col <= range.endCol; col++) {
        cells.push({ row: recordRow, col: sourceColFor(col) });
      }
    }
  }
  return cells;
}

function selectedSearchScopeKey() {
  return activeSelectionRanges().map((range) => {
    const startSourceRow = rowSource.get(range.startRow) ?? range.startRow + dataStartRow;
    const endSourceRow = rowSource.get(range.endRow) ?? range.endRow + dataStartRow;
    return `${Math.min(startSourceRow, endSourceRow)}:${Math.max(startSourceRow, endSourceRow)}:${sourceColFor(range.startCol)}:${sourceColFor(range.endCol)}`;
  }).join(";");
}

function emptyFindState() {
  return { key: "", criteriaKey: "", search: null, matches: [], total: 0, offset: 0, limit: findPageSize, truncated: false, index: 0, scopeCells: [], scopeColumn: undefined, elapsedMs: 0, streamed: false };
}

function invalidateFindState(options = {}) {
  clearFindSourcePreview();
  if (activeFindController) {
    activeFindController.abort();
    finishFindProgress(activeFindController);
  }
  if (!options.keepLargeJob) stopLargeFindJob(documentId);
  findState = emptyFindState();
  clearReplacePreview();
  updateFindMatchCount();
  updateFindHighlightDataset();
}

function updateFindMatchCount() {
  const current = findState.matches.length ? findState.offset + findState.index + 1 : 0;
  const total = findState.total || 0;
  findMatchCount.textContent = `${current.toLocaleString()}/${total.toLocaleString()}${findState.totalFinal === false ? "+" : ""}`;
  const enabled = Boolean(documentId && total > 0);
  findPrevButton.disabled = !enabled;
  findNextButton.disabled = !enabled;
}

function updateFindHighlightDataset() {
  const match = findState.matches[findState.index];
  if (!match || !findState.search || (viewMapped && !Number.isInteger(match.viewRow))) {
    document.body.dataset.findHighlight = "";
    return;
  }
  const displayRow = viewMapped ? match.viewRow : Math.max(0, match.row - dataStartRow);
  const visibleCol = visibleColForSource(match.col);
  const value = visibleCol >= 0 ? valueAt(displayRow, visibleCol) : "";
  const serverRanges = normalizeServerFindRanges(value, match);
  const ranges = serverRanges.length ? serverRanges : findTextRanges(value, findState.search);
  document.body.dataset.findHighlight = ranges
    .map((range) => `${displayRow}:${visibleCol}:${range.start}-${range.end}`)
    .join(",");
}

function toggleFindOption(option) {
  if (option === "case") findCaseSensitive = !findCaseSensitive;
  if (option === "whole") findWholeCell = !findWholeCell;
  if (option === "regex") findRegex = !findRegex;
  if (option === "selection") findInSelection = !findInSelection;
  invalidateFindState();
  updateFindOptionButtons();
}

function updateFindOptionButtons() {
  setPressed(findCaseButton, findCaseSensitive);
  setPressed(findWholeButton, findWholeCell);
  setPressed(findRegexButton, findRegex);
  setPressed(findSelectionButton, findInSelection);
}

function setPressed(button, pressed) {
  button.classList.toggle("active", pressed);
  button.setAttribute("aria-pressed", String(pressed));
}

function setActiveFilter(filter) {
  activeFilter = filter;
  renderViewChips();
}

function clearActiveFilter() {
  activeFilter = null;
  renderViewChips();
}

function localizedFilterDisplay(filter) {
  const display = String(filter?.display || "");
  return display.replace(/^Filter:/i, `${t("view.filter")}:`);
}

function canonicalSortDisplay(keys = sortKeys) {
  return keys.length ? `Sort: ${formatSortKeys(keys)}` : "";
}

function localizedSortDisplay(keys = sortKeys) {
  return keys.length ? tf("view.chip.activeSort", { sort: formatSortKeysLocalized(keys) }) : "";
}

function localizedSavedSortDisplay(savedSort) {
  const keys = Array.isArray(savedSort?.keys) ? savedSort.keys : [];
  if (savedSort?.filter) return `${localizedFilterDisplay(savedSort.filter)}; ${tf("view.chip.activeSort", { sort: formatStoredSortKeysLocalized(keys) })}`;
  if (keys.length) return tf("view.chip.activeSort", { sort: formatStoredSortKeysLocalized(keys) });
  return String(savedSort?.display || "").replace(/^Sort:/i, `${t("view.sort")}:`);
}

function setChipButtonText(button, labelKey, titleKey, values = {}) {
  button.textContent = tf(labelKey, values);
  const title = tf(titleKey, values);
  button.title = title;
  button.setAttribute("aria-label", title);
}

function renderViewChips() {
  const saved = savedFilters();
  const recent = recentFilters();
  const savedSortsList = savedSorts();
  const activeSort = canonicalSortDisplay();
  const activeSortLabel = localizedSortDisplay();
  refreshFilterDropdown(saved, recent);
  viewChips.replaceChildren();
  if (!activeFilter && !activeSort && saved.length === 0 && savedSortsList.length === 0) {
    viewChips.hidden = true;
    document.body.dataset.activeFilter = "";
    document.body.dataset.activeFilterBuilderRows = "0";
    document.body.dataset.activeSort = "";
    document.body.dataset.savedFilterCount = "0";
    document.body.dataset.recentFilterCount = String(recent.length);
    document.body.dataset.savedSortCount = "0";
    return;
  }
  viewChips.hidden = false;
  document.body.dataset.activeFilter = activeFilter?.display ?? "";
  document.body.dataset.activeFilterBuilderRows = String(normalizeConditionBuilderRows(activeFilter?.builderRows).length);
  document.body.dataset.activeSort = activeSort;
  document.body.dataset.savedFilterCount = String(saved.length);
  document.body.dataset.recentFilterCount = String(recent.length);
  document.body.dataset.savedSortCount = String(savedSortsList.length);

  if (activeFilter) {
    const display = localizedFilterDisplay(activeFilter);
    const chip = document.createElement("div");
    chip.className = "view-chip";
    chip.title = display;

    const label = document.createElement("span");
    label.textContent = display;

    const sqlButton = document.createElement("button");
    sqlButton.type = "button";
    sqlButton.dataset.command = "view.openFilterInSQL";
    sqlButton.disabled = Boolean(largeRead) || !activeFilter.sqlQuery;
    setChipButtonText(sqlButton, "view.chip.sql", "view.chip.openSql");
    sqlButton.addEventListener("click", () => executeCommand("view.openFilterInSQL"));

    const editButton = document.createElement("button");
    editButton.type = "button";
    editButton.dataset.command = "view.editFilterBuilder";
    setChipButtonText(editButton, "view.chip.edit", "view.chip.editBuilder");
    editButton.addEventListener("click", () => executeCommand("view.editFilterBuilder"));

    const saveButton = document.createElement("button");
    saveButton.type = "button";
    saveButton.dataset.command = "view.saveFilter";
    setChipButtonText(saveButton, "view.chip.save", "view.chip.saveFilter");
    saveButton.addEventListener("click", () => executeCommand("view.saveFilter"));

    const clearButton = document.createElement("button");
    clearButton.type = "button";
    clearButton.dataset.command = "view.clear";
    setChipButtonText(clearButton, "view.chip.clear", "view.chip.clearView");
    clearButton.addEventListener("click", () => executeCommand("view.clear"));

    chip.append(label, sqlButton);
    if (normalizeConditionBuilderRows(activeFilter.builderRows).length) {
      chip.append(editButton);
    }
    chip.append(saveButton, clearButton);
    viewChips.append(chip);
  }

  if (activeSort) {
    const chip = document.createElement("div");
    chip.className = "view-chip active-sort-chip";
    chip.title = activeSortLabel;

    const label = document.createElement("span");
    label.textContent = activeSortLabel;

    const saveButton = document.createElement("button");
    saveButton.type = "button";
    setChipButtonText(saveButton, "view.chip.save", "view.chip.saveSort");
    saveButton.addEventListener("click", () => saveActiveSort());

    const combinedButton = document.createElement("button");
    combinedButton.type = "button";
    combinedButton.dataset.command = "view.saveCombined";
    combinedButton.title = t("view.chip.saveCombined");
    combinedButton.setAttribute("aria-label", combinedButton.title);
    combinedButton.disabled = !canSaveCombinedView();
    if (combinedButton.disabled && activeFilter) combinedButton.title = t("view.status.combinedUnavailable");
    workbench.setIcon(combinedButton, "save", true);
    combinedButton.addEventListener("click", () => saveActiveSort(true));

    const removeButton = document.createElement("button");
    removeButton.type = "button";
    setChipButtonText(removeButton, "view.chip.removeSortKey", "view.chip.removeLastSortKey");
    removeButton.disabled = sortKeys.length <= 1;
    removeButton.addEventListener("click", removeLastSortKey);

    const clearButton = document.createElement("button");
    clearButton.type = "button";
    setChipButtonText(clearButton, "view.chip.clear", "view.chip.clearView");
    clearButton.addEventListener("click", clearView);

    chip.append(label, saveButton, combinedButton, removeButton, clearButton);
    viewChips.append(chip);
  }

  for (const filter of saved) {
    const values = { name: filter.name };
    const chip = document.createElement("div");
    chip.className = "view-chip saved-filter-chip";
    chip.title = localizedFilterDisplay(filter);
    chip.dataset.filterId = filter.id;

    const label = document.createElement("span");
    label.textContent = tf("view.chip.savedFilter", values);

    const applyButton = document.createElement("button");
    applyButton.type = "button";
    setChipButtonText(applyButton, "view.chip.apply", "view.chip.applySavedFilter", values);
    applyButton.addEventListener("click", () => applySavedFilter(filter.id));

    const editButton = document.createElement("button");
    editButton.type = "button";
    setChipButtonText(editButton, "view.chip.edit", "view.chip.editBuilder", values);
    editButton.addEventListener("click", () => openSavedFilterInBuilder(filter.id));

    const deleteButton = document.createElement("button");
    deleteButton.type = "button";
    setChipButtonText(deleteButton, "view.chip.delete", "view.chip.deleteSavedFilter", values);
    deleteButton.addEventListener("click", () => deleteSavedFilter(filter.id));

    chip.append(label, applyButton);
    if (normalizeConditionBuilderRows(filter.builderRows).length) {
      chip.append(editButton);
    }
    chip.append(deleteButton);
    viewChips.append(chip);
  }

  for (const savedSort of savedSortsList) {
    const values = { name: savedSort.name };
    const chip = document.createElement("div");
    chip.className = `view-chip saved-sort-chip${savedSort.filter ? " saved-view-chip" : ""}`;
    chip.title = localizedSavedSortDisplay(savedSort);
    chip.dataset.sortId = savedSort.id;

    const label = document.createElement("span");
    label.textContent = tf(savedSort.filter ? "view.chip.savedCombined" : "view.chip.savedSort", values);

    const applyButton = document.createElement("button");
    applyButton.type = "button";
    setChipButtonText(applyButton, "view.chip.apply", savedSort.filter ? "view.chip.applySavedCombined" : "view.chip.applySavedSort", values);
    applyButton.addEventListener("click", () => applySavedSort(savedSort.id));

    const deleteButton = document.createElement("button");
    deleteButton.type = "button";
    setChipButtonText(deleteButton, "view.chip.delete", savedSort.filter ? "view.chip.deleteSavedCombined" : "view.chip.deleteSavedSort", values);
    deleteButton.addEventListener("click", () => deleteSavedSort(savedSort.id));

    chip.append(label, applyButton, deleteButton);
    viewChips.append(chip);
  }
}

function recentFilters() {
  if (filterHistoryLimit === 0) return [];
  try {
    const parsed = presetStore.read(recentFiltersStorageKey);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map(normalizeRecentFilter)
      .filter(Boolean)
      .slice(0, filterHistoryLimit);
  } catch {
    return [];
  }
}

function normalizeRecentFilter(filter) {
  if (!filter || typeof filter !== "object") return null;
  const body = normalizeRecentFilterBody(filter.body);
  const expression = typeof filter.expression === "string" && filter.expression.trim()
    ? filter.expression.trim()
    : (body?.expression || "");
  if (!body) return null;
  const display = typeof filter.display === "string" && filter.display.trim()
    ? filter.display.trim()
    : `Filter: where ${expression}`;
  return {
    id: typeof filter.id === "string" && filter.id ? filter.id : recentFilterID(body, expression),
    input: typeof filter.input === "string" && filter.input.trim() ? filter.input.trim() : recentFilterInput(body, expression),
    display,
    expression,
    body,
    builderRows: normalizeConditionBuilderRows(filter.builderRows),
    createdAt: typeof filter.createdAt === "string" && filter.createdAt ? filter.createdAt : new Date().toISOString(),
  };
}

function normalizeRecentFilterBody(body) {
  return normalizeFilterBody(body);
}

function recentFilterInput(body, expression) {
  if (body?.query?.length > 4096) return "";
  if (body?.mode === "sql") return `where ${expression}`;
  return body?.query || `where ${expression}`;
}

async function saveRecentFilters(filters) {
  const next = await writeSavedViewCollection(recentFiltersStorageKey, filters, normalizeRecentFilter,
    filter => filterBodySignature(filter.body), filterHistoryLimit);
  if (!next) return false;
  document.body.dataset.recentFilterCount = String(next.length);
  syncFilterHistoryControls();
  refreshFilterDropdown(savedFilters(), next);
  if (viewMode === "settings") renderSettingsPanel();
  return true;
}

async function rememberRecentFilter(body, descriptor) {
  if (filterHistoryLimit === 0 || !descriptor?.body) return;
  const normalizedBody = normalizeRecentFilterBody(body);
  if (!normalizedBody) return;
  const expression = descriptor.expression;
  const saved = {
    id: recentFilterID(normalizedBody, expression),
    input: recentFilterInput(normalizedBody, expression),
    display: descriptor.display,
    expression,
    body: normalizedBody,
    builderRows: normalizeConditionBuilderRows(descriptor.builderRows),
    createdAt: new Date().toISOString(),
  };
  if (!await saveRecentFilters(current => [saved, ...current])) return;
  document.body.dataset.recentFilterPreview = `${saved.input}|${saved.expression}`;
}

function recentFilterID(body, expression) {
  return `recent-filter-${hashText(recentFilterSignature(body, expression))}`;
}

function recentFilterSignature(body, expression) {
  return filterBodySignature(body);
}

function refreshFilterDropdown(saved = savedFilters(), recent = recentFilters()) {
  if (!recentFilterSelect) return;
  recentFilterSelect.replaceChildren();
  recentFilterSelect.append(filterDropdownOption("", t("view.filters")));
  if (recent.length) {
    const group = document.createElement("optgroup");
    group.label = t("view.filters.recent");
    for (const filter of recent) {
      group.append(filterDropdownOption(`recent:${filter.id}`, filter.input || filter.display));
    }
    recentFilterSelect.append(group);
  }
  if (saved.length) {
    const group = document.createElement("optgroup");
    group.label = t("view.filters.saved");
    for (const filter of saved) {
      group.append(filterDropdownOption(`saved:${filter.id}`, filter.name));
    }
    recentFilterSelect.append(group);
  }
  recentFilterSelect.value = "";
  recentFilterSelect.disabled = recent.length === 0 && saved.length === 0;
  document.body.dataset.filterDropdownRecentCount = String(recent.length);
  document.body.dataset.filterDropdownSavedCount = String(saved.length);
  document.body.dataset.filterDropdownOptions = [
    ...recent.map((filter) => `recent:${filter.input}`),
    ...saved.map((filter) => `saved:${filter.name}`),
  ].join("|");
}

function filterDropdownOption(value, label) {
  const option = document.createElement("option");
  option.value = value;
  option.textContent = label;
  return option;
}

async function applyFilterDropdownSelection() {
  const value = recentFilterSelect.value;
  recentFilterSelect.value = "";
  if (!value) return;
  const [kind, id] = value.split(":");
  if (kind === "saved") {
    await applySavedFilter(id);
    return;
  }
  if (kind !== "recent" || !documentId) return;
  const filter = recentFilters().find((item) => item.id === id);
  if (!filter) {
    status.textContent = t("view.status.recentFilterNotFound");
    refreshFilterDropdown();
    return;
  }
  commandInput.value = filter.input;
  document.body.dataset.recentFilterApplied = filter.input;
  await applyFilterRequest(
    { documentId, ...filter.body },
    `Recent filter ${savedFilterName(filter.display)}`,
    selected.col,
    { matched: "view.status.recentFilterMatched" },
    { builderRows: filter.builderRows },
  );
}

function savedFilters() {
  try {
    const parsed = presetStore.read(savedFiltersStorageKey);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map(normalizeSavedFilterImport)
      .filter(Boolean)
      .slice(0, savedFiltersLimit);
  } catch {
    return [];
  }
}

async function writeSavedViewCollection(key, values, normalize, signature, limit) {
  try {
    let next;
    await presetStore.write(key, current => {
      const seen = new Set();
      const unique = [];
      for (const item of typeof values === "function" ? values(current) : values) {
        const normalized = normalize(item);
        const id = normalized && signature(normalized);
        if (!id || seen.has(id)) continue;
        seen.add(id);
        unique.push(normalized);
      }
      next = unique.slice(0, limit);
      return next;
    });
    return next;
  } catch (error) {
    status.textContent = tf("view.status.savedViewWriteFailed", { message: error.message });
    return false;
  }
}

async function saveSavedFilters(filters) {
  const next = await writeSavedViewCollection(savedFiltersStorageKey, filters, normalizeSavedFilterImport,
    filter => filterBodySignature(filter.body), savedFiltersLimit);
  if (!next) return false;
  document.body.dataset.savedFilterCount = String(next.length);
  refreshFilterDropdown(next, recentFilters());
  if (viewMode === "settings") renderSettingsPanel();
  return true;
}

async function materializeActiveFilter() {
  const filter = activeFilter, view = largeView, id = documentId;
  if (!filter?.captureOptions) return true;
  try {
    const query = await readFilterLiteral(queryIdentity(view), false);
    if (id !== documentId || activeFilter !== filter || !sameQueryIdentity(view, largeView)) return false;
    const { captureOptions, ...display } = filter;
    const resolved = { ...display, body: normalizeFilterBody({ ...captureOptions, query }) };
    const job = largeViews.get(id);
    if (!job || !sameQueryIdentity(job.status, view)) return false;
    job.descriptor = resolved;
    job.error = "";
    largeViewError = "";
    setActiveFilter(resolved);
    syncLargeViewUI();
    return true;
  } catch (error) {
    if (id === documentId && activeFilter === filter) status.textContent = tf("view.status.conditionReadFailed", { message: error.message });
    return false;
  }
}

async function saveActiveFilter() {
  if (!await materializeActiveFilter()) return;
  if (!storedFilterBody(activeFilter)) {
    status.textContent = t("view.status.saveFilterFirst");
    return;
  }
  const saved = {
    id: savedFilterID(filterBodySignature(storedFilterBody(activeFilter))),
    name: savedFilterName(activeFilter.display),
    display: activeFilter.display,
    expression: activeFilter.expression,
    body: storedFilterBody(activeFilter),
    builderRows: normalizeConditionBuilderRows(activeFilter.builderRows),
    createdAt: new Date().toISOString(),
  };
  if (!await saveSavedFilters(current => [saved, ...current])) return;
  renderViewChips();
  document.body.dataset.savedFilterPreview = `${saved.name}|${saved.expression}`;
  status.textContent = tf("view.status.savedFilter", { name: saved.name });
}

async function applySavedFilter(filterID) {
  if (!documentId) return;
  const filter = savedFilters().find((item) => item.id === filterID);
  if (!filter) {
    status.textContent = t("view.status.savedFilterNotFound");
    renderViewChips();
    return;
  }
  commandInput.value = recentFilterInput(filter.body, filter.expression);
  document.body.dataset.savedFilterApplied = filter.name;
  await applyFilterRequest(
    { documentId, ...filter.body },
    `Saved filter ${filter.name}`,
    selected.col,
    { matched: "view.status.savedFilterMatched" },
    { builderRows: filter.builderRows },
  );
}

async function deleteSavedFilter(filterID) {
  const before = savedFilters();
  const next = before.filter((filter) => filter.id !== filterID);
  if (!await saveSavedFilters(current => current.filter(filter => filter.id !== filterID))) return;
  renderViewChips();
  status.textContent = before.length === next.length ? t("view.status.savedFilterNotFound") : t("view.status.deletedSavedFilter");
}

function savedSorts() {
  try {
    const parsed = presetStore.read(savedSortsStorageKey);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map(normalizeSavedSortImport)
      .filter(Boolean)
      .slice(0, savedSortsLimit);
  } catch {
    return [];
  }
}

function normalizeStoredSortKey(key) {
  if (!key || typeof key !== "object") return null;
  const column = Number(key.column);
  if (!Number.isInteger(column) || column < 0) return null;
  const mode = ["auto", "number", "date", "length", "text"].includes(key.mode)
    ? key.mode
    : (key.numeric ? "number" : "auto");
  return {
    column,
    descending: Boolean(key.descending),
    numeric: Boolean(key.numeric || mode === "number"),
    mode,
    name: typeof key.name === "string" ? key.name : "",
  };
}

async function saveSavedSorts(sorts) {
  const next = await writeSavedViewCollection(savedSortsStorageKey, sorts, normalizeSavedSortImport,
    sort => savedSortSignature(sort.keys, sort.filter), savedSortsLimit);
  if (!next) return false;
  document.body.dataset.savedSortCount = String(next.length);
  if (viewMode === "settings") renderSettingsPanel();
  return true;
}

function canSaveCombinedView() {
  return Boolean(activeFilter && (storedFilterBody(activeFilter) || activeFilter.captureOptions) && sortKeys.length && sortStable && sortReplayKeys?.length);
}

async function saveActiveSort(combined = false) {
  if (combined && !await materializeActiveFilter()) return;
  if (combined && !canSaveCombinedView()) {
    status.textContent = t("view.status.combinedUnavailable");
    return;
  }
  if (!sortKeys.length) {
    status.textContent = t("view.status.saveSortFirst");
    return;
  }
  const keys = (combined ? sortReplayKeys : sortKeys).map(storedSortKey);
  const filter = combined ? normalizeSavedFilterImport(activeFilter) : null;
  if (combined && !filter) return;
  const display = `${filter ? `${filter.display}; ` : ""}Sort: ${formatStoredSortKeys(keys)}`;
  const saved = {
    id: savedSortID(keys, filter),
    name: savedSortName(display),
    display,
    keys,
    stable: sortStable,
    ...(filter ? { filter } : {}),
    createdAt: new Date().toISOString(),
  };
  if (!await saveSavedSorts(current => [saved, ...current])) return;
  renderViewChips();
  document.body.dataset.savedSortPreview = `${saved.name}|${savedSortSignature(saved.keys)}`;
  status.textContent = tf(combined ? "view.status.savedCombined" : "view.status.savedSort", { name: saved.name });
}

async function applySavedSort(sortID) {
  if (!documentId) return;
  const savedSort = savedSorts().find((item) => item.id === sortID);
  if (!savedSort) {
    status.textContent = t("view.status.savedSortNotFound");
    renderViewChips();
    return;
  }
  const resolvedKeys = resolveStoredSortKeys(savedSort.keys);
  if (resolvedKeys.length === 0 || (savedSort.filter && resolvedKeys.length !== savedSort.keys.length)) {
    status.textContent = t("view.status.savedSortNoColumns");
    renderViewChips();
    return;
  }
  const primaryVisibleCol = Math.max(0, visibleColForSource(resolvedKeys[0].column));
  if (savedSort.filter) {
    const body = storedFilterBody(savedSort.filter);
    if (!body) return;
    if (largeRead) {
      if (largeReadCommandBlocked("view.sort")) return;
      await largeViews.change({ documentId, generation: largeRead.generation, sortKeys: resolvedKeys,
        options: body, descriptor: savedSort.filter, preserveCol: primaryVisibleCol });
      return;
    }
    const id = documentId, activation = documentActivationVersion;
    const applied = await applyFilterRequest({ documentId: id, ...body }, savedSort.filter.display,
      primaryVisibleCol, {}, { builderRows: savedSort.filter.builderRows, reapplySort: false });
    if (!applied || documentId !== id || documentActivationVersion !== activation) return;
    setActiveFilter(savedSort.filter);
  }
  document.body.dataset.savedSortApplied = savedSort.name;
  await applySortKeys(
    resolvedKeys,
    primaryVisibleCol,
    tf("view.status.savedSortApplied", { name: savedSort.name, sort: formatSortKeysLocalized(resolvedKeys) }),
    { stable: savedSort.stable !== false },
  );
}

async function deleteSavedSort(sortID) {
  const before = savedSorts();
  const next = before.filter((sort) => sort.id !== sortID);
  if (!await saveSavedSorts(current => current.filter(sort => sort.id !== sortID))) return;
  renderViewChips();
  status.textContent = before.length === next.length ? t("view.status.savedSortNotFound") : t("view.status.deletedSavedSort");
}

function exportSavedViews() {
  const filters = savedFilters();
  const sorts = savedSorts();
  const payload = {
    kind: savedViewsExportKind,
    version: sorts.some(sort => sort.filter) ? 3 : 2,
    exportedAt: new Date().toISOString(),
    filters,
    sorts,
  };
  const text = `${JSON.stringify(payload, null, 2)}\n`;
  window.__opencsvLastSavedViewExportText = text;
  document.body.dataset.savedViewExport = `${filters.length}:${sorts.length}`;
  document.body.dataset.savedViewExportPreview = text.slice(0, 500);
  triggerDownload(text, "opencsv-saved-views.json", "application/json;charset=utf-8");
  status.textContent = tf("view.status.exportedSavedViews", {
    filters: formatCount(filters.length),
    sorts: formatCount(sorts.length),
  });
}

function showSavedViewImportPanel() {
  openSettingsPanel();
  savedViewImportPanel.hidden = false;
  savedViewImportText.value = "";
  document.body.dataset.savedViewImportPanel = "open";
  syncSavedViewImportControls();
  savedViewImportText.focus();
}

function cancelSavedViewImport() {
  savedViewImportPanel.hidden = true;
  savedViewImportText.value = "";
  document.body.dataset.savedViewImportPanel = "closed";
  syncSavedViewImportControls();
}

function syncSavedViewImportControls() {
  if (!savedViewImportText) return;
  applySavedViewImportButton.disabled = savedViewImportText.value.trim() === "";
}

async function applySavedViewImport() {
  try {
    const imported = parseSavedViewImport(savedViewImportText.value);
    if (!await saveSavedFilters(current => [...imported.filters, ...current])) return;
    if (!await saveSavedSorts(current => [...imported.sorts, ...current])) return;
    savedViewImportPanel.hidden = true;
    savedViewImportText.value = "";
    document.body.dataset.savedViewImport = `${imported.filters.length}:${imported.sorts.length}`;
    document.body.dataset.savedViewImportPanel = "closed";
    renderViewChips();
    renderSettingsPanel();
    status.textContent = tf("view.status.importedSavedViews", {
      filters: formatCount(imported.filters.length),
      sorts: formatCount(imported.sorts.length),
    });
  } catch (error) {
    status.textContent = tf("view.status.savedViewImportFailed", { message: error.message });
    document.body.dataset.savedViewImport = "error";
  }
  syncSavedViewImportControls();
}

function parseSavedViewImport(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("invalid JSON");
  }
  if (!Array.isArray(parsed) && parsed?.kind !== undefined && parsed.kind !== savedViewsExportKind) {
    throw new Error("unsupported saved view format");
  }
  if (!Array.isArray(parsed) && parsed?.version !== undefined && ![1, 2, 3].includes(parsed.version)) {
    throw new Error("unsupported saved view version");
  }
  const rawFilters = Array.isArray(parsed) ? parsed : parsed?.filters;
  const rawSorts = Array.isArray(parsed?.sorts) ? parsed.sorts : [];
  if (!Array.isArray(rawFilters) && !Array.isArray(parsed?.sorts)) {
    throw new Error("missing filters or sorts array");
  }
  return {
    filters: (Array.isArray(rawFilters) ? rawFilters : [])
      .map(normalizeSavedFilterImport)
      .filter(Boolean),
    sorts: (Array.isArray(rawSorts) ? rawSorts : [])
      .map(normalizeSavedSortImport)
      .filter(Boolean),
  };
}

function normalizeSavedFilterImport(filter) {
  if (!filter || typeof filter !== "object" || typeof filter.expression !== "string") return null;
  const expression = filter.expression.trim().replace(/^where\s+/i, "");
  const body = storedFilterBody(filter);
  if (!body) return null;
  const display = typeof filter.display === "string" && filter.display.trim()
    ? filter.display.trim()
    : `Filter: where ${expression}`;
  return {
    id: typeof filter.id === "string" && filter.id ? filter.id : savedFilterID(filterBodySignature(body)),
    name: typeof filter.name === "string" && filter.name.trim() ? filter.name.trim() : savedFilterName(display),
    display,
    expression,
    body,
    builderRows: normalizeConditionBuilderRows(filter.builderRows),
    createdAt: typeof filter.createdAt === "string" && filter.createdAt ? filter.createdAt : new Date().toISOString(),
  };
}

function normalizeSavedSortImport(sort) {
  if (!sort || typeof sort !== "object") return null;
  const combined = Object.hasOwn(sort, "filter");
  const filter = combined ? normalizeSavedFilterImport(sort.filter) : null;
  if (combined && (!filter || (sort.stable !== undefined && sort.stable !== true) || !Array.isArray(sort.keys) || sort.keys.length > 64 ||
    sort.keys.some(key => !key || !Number.isSafeInteger(key.column) || key.column < 0 ||
      !["auto", "number", "date", "length", "text"].includes(key.mode) ||
      (key.descending !== undefined && typeof key.descending !== "boolean") ||
      (key.numeric !== undefined && typeof key.numeric !== "boolean")))) return null;
  const keys = Array.isArray(sort.keys) ? sort.keys.map(normalizeStoredSortKey).filter(Boolean) : [];
  if (keys.length === 0) return null;
  const display = typeof sort.display === "string" && sort.display.trim()
    ? sort.display.trim()
    : `Sort: ${formatStoredSortKeys(keys)}`;
  return {
    id: typeof sort.id === "string" && sort.id ? sort.id : savedSortID(keys, filter),
    name: typeof sort.name === "string" && sort.name.trim() ? sort.name.trim() : savedSortName(display),
    display,
    keys,
    stable: sort.stable !== false,
    ...(filter ? { filter } : {}),
    createdAt: typeof sort.createdAt === "string" && sort.createdAt ? sort.createdAt : new Date().toISOString(),
  };
}

function storedSortKey(key) {
  return {
    column: key.column,
    descending: Boolean(key.descending),
    numeric: Boolean(key.numeric),
    mode: key.mode || (key.numeric ? "number" : "auto"),
    name: columnNameForSource(key.column),
  };
}

function resolveStoredSortKeys(keys) {
  return keys
    .map((key) => {
      const sourceCol = resolveStoredSortColumn(key);
      if (sourceCol < 0 || sourceCol >= allColumns.length) return null;
      return {
        column: sourceCol,
        descending: Boolean(key.descending),
        numeric: Boolean(key.numeric || key.mode === "number"),
        mode: key.mode || (key.numeric ? "number" : "auto"),
      };
    })
    .filter(Boolean);
}

function resolveStoredSortColumn(key) {
  if (key.name) {
    const exact = allColumns.find((column) => column.name === key.name);
    if (exact) return exact.sourceCol;
    const lower = key.name.toLowerCase();
    const folded = allColumns.find((column) => column.name.toLowerCase() === lower);
    if (folded) return folded.sourceCol;
  }
  return Number.isInteger(key.column) ? key.column : -1;
}

function savedSortID(keys, filter) {
  return `sort-${hashText(savedSortSignature(keys, filter))}`;
}

function savedSortSignature(keys, filter) {
  const signature = keys
    .map((key) => `${key.column}:${key.name || ""}:${key.mode || "auto"}:${key.descending ? "desc" : "asc"}`)
    .join("|");
  return filter ? `${signature}|filter:${filterBodySignature(storedFilterBody(filter))}` : signature;
}

function savedSortName(display) {
  const base = String(display || "")
    .replace(/^Sort:\s*/i, "")
    .trim();
  return base.length > 48 ? `${base.slice(0, 45)}...` : base || "Saved sort";
}

function formatStoredSortKeys(keys) {
  return keys
    .map((key) => {
      const label = key.name || columnNameForSource(key.column);
      const modeLabel = key.mode && key.mode !== "auto" ? ` ${key.mode}` : "";
      return `${label}${modeLabel} ${key.descending ? "descending" : "ascending"}`;
    })
    .join(", then ");
}

function formatStoredSortKeysLocalized(keys) {
  return keys
    .map((key) => {
      const label = key.name || columnNameForSource(key.column);
      const mode = sortModeLabel(key.mode);
      const modeLabel = mode ? ` ${mode}` : "";
      const direction = key.descending ? t("sort.direction.descending") : t("sort.direction.ascending");
      return `${label}${modeLabel} ${direction}`;
    })
    .join(t("sort.join.then"));
}

function savedFilterID(expression) {
  return `filter-${hashText(expression)}`;
}

function savedFilterName(display) {
  const base = String(display || "")
    .replace(/^Filter:\s*/i, "")
    .replace(/^where\s+/i, "")
    .trim();
  return base.length > 42 ? `${base.slice(0, 39)}...` : base || "Saved filter";
}

function hashText(value) {
  let hash = 2166136261;
  for (const char of String(value)) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function openActiveFilterInSQL() {
  if (!activeFilter?.sqlQuery) return;
  sqlInput.value = activeFilter.sqlQuery;
  document.body.dataset.sqlFilterPreview = activeFilter.sqlQuery;
  setViewMode("sql");
  status.textContent = t("view.status.filterToSql");
}

function replayFilterRowsInBuilder(builderRows) {
  builderRows = normalizeConditionBuilderRows(builderRows);
  if (!builderRows.length) return;
  setViewMode("grid");
  openConditionBuilder();
  setConditionBuilderRows(builderRows);
  const built = conditionBuilderExpressionFromDOM();
  if (built) {
    renderConditionPreview(built.expression, "ready");
    document.body.dataset.conditionBuilderPreview = built.expression;
    document.body.dataset.conditionBuilderPreviewState = "ready";
    document.body.dataset.conditionNestedGroupCount = String(
      built.groupedTerms.reduce((sum, term) => sum + term.groupStart, 0),
    );
    document.body.dataset.conditionRowCount = String(built.builders.length);
    document.body.dataset.conditionGroupingMode = built.hasExplicitGroups ? "explicit" : "implicit";
  }
  return builderRows;
}

function focusReplayedConditionBuilder() {
  conditionValue.focus();
  if (conditionOperatorNeedsValue(conditionOperator.value)) conditionValue.select();
}

function openActiveFilterInBuilder() {
  const builderRows = replayFilterRowsInBuilder(activeFilter?.builderRows);
  if (!builderRows) return;
  document.body.dataset.conditionBuilderReopened = `${builderRows.length}:${activeFilter.expression || ""}`;
  status.textContent = t("view.status.filterToBuilder");
  focusReplayedConditionBuilder();
}

function openSavedFilterInBuilder(filterID) {
  const filter = savedFilters().find((item) => item.id === filterID);
  if (!filter) {
    status.textContent = t("view.status.savedFilterNotFound");
    renderViewChips();
    return;
  }
  const builderRows = replayFilterRowsInBuilder(filter.builderRows);
  if (!builderRows) return;
  commandInput.value = `where ${filter.expression}`;
  document.body.dataset.savedFilterBuilderReopened = `${filter.name}:${builderRows.length}:${filter.expression}`;
  status.textContent = t("view.status.filterToBuilder");
  focusReplayedConditionBuilder();
}

function filterDescriptorFromRequest(body, label, options = {}) {
  const descriptor = describeFilterRequest(body, label, options);
  return descriptor ? { ...descriptor, body: normalizeFilterBody(body) } : null;
}

function describeFilterRequest(body, label, options = {}) {
  if (body.queryCell || body.query?.length > 4096) {
    const value = body.query?.slice(0, 120) || "";
    return { display: `Filter: ${columnNameForSource(body.column)} contains ${value ? `${value}...` : t("view.selectedValue")}`,
      expression: "", sqlQuery: "" };
  }
  if (body.mode === "values") {
    const included = valueFilterDescriptor(body.column, body.values, body.includeBlank);
    if (!body.excludeValues) return included;
    const expression = included?.expression ? `NOT (${included.expression})` : "1 = 1";
    return filterDescriptor(tf("column.valuesExcept", { column: columnNameForSource(body.column), count: body.values.length + Number(body.includeBlank) }), expression);
  }
  if (body.mode === "sql" && body.expression) {
    return filterDescriptor(`where ${body.expression}`, body.expression, options);
  }
  if (body.query && Number.isInteger(body.column)) {
    const expression = likeConditionExpression(sqlColumnIdentifier(body.column), body.query, {
      prefixAny: true,
      suffixAny: true,
    });
    return filterDescriptor(`${columnNameForSource(body.column)} contains ${body.query}`, expression, options);
  }
  if (body.query) {
    const expression = containsAnyColumnExpression(body.query);
    return filterDescriptor(`contains ${body.query}`, expression, options);
  }
  return null;
}

function valueFilterDescriptor(sourceCol, values, includeBlank) {
  const parts = [];
  if (values.length === 1) {
    parts.push(`${sqlColumnIdentifier(sourceCol)} = ${sqlStringLiteral(values[0])}`);
  } else if (values.length > 1) {
    parts.push(`${sqlColumnIdentifier(sourceCol)} IN (${values.map(sqlStringLiteral).join(", ")})`);
  }
  if (includeBlank) {
    parts.push(`${sqlColumnIdentifier(sourceCol)} = ''`);
  }
  const expression = parts.join(" OR ") || "1 = 0";
  const count = values.length + (includeBlank ? 1 : 0);
  return filterDescriptor(`${columnNameForSource(sourceCol)}: ${count} values`, expression);
}

function filterDescriptor(display, expression, options = {}) {
  if (!expression) return null;
  const descriptor = {
    display: `Filter: ${display}`,
    expression,
    sqlQuery: `SELECT * FROM current WHERE ${expression} LIMIT 500`,
  };
  const builderRows = normalizeConditionBuilderRows(options.builderRows);
  if (builderRows.length) {
    descriptor.builderRows = builderRows;
    const terms = builderRows.map((row) => ({
      ...row,
      expression: conditionExpression(Number(row.column), row.operator, row.value, conditionValue, true),
    }));
    const sqlExpression = terms.some((row) => row.groupStart || row.groupEnd)
      ? conditionGroupedExpression(terms)
      : conditionNodesExpression(terms);
    if (sqlExpression) descriptor.sqlQuery = `SELECT * FROM current WHERE ${sqlExpression} LIMIT 500`;
  }
  return descriptor;
}

function containsAnyColumnExpression(query) {
  const sourceColumns = (allColumns.length ? allColumns : columns)
    .map((column) => column.sourceCol)
    .filter((sourceCol, index, values) => values.indexOf(sourceCol) === index);
  const columnsToSearch = sourceColumns.length ? sourceColumns : [0];
  return columnsToSearch
    .map((sourceCol) =>
      likeConditionExpression(sqlColumnIdentifier(sourceCol), query, { prefixAny: true, suffixAny: true }),
    )
    .join(" OR ");
}

async function filterCurrentQuery() {
  if (!documentId) return;
  const query = commandInput.value.trim();
  if (!query) {
    await clearView();
    return;
  }
  const useSQL = looksLikeSQLFilter(query);
  const expression = stripWherePrefix(query);
  await applyFilterRequest(
    useSQL
      ? { documentId, mode: "sql", expression }
      : { documentId, query },
    useSQL ? "SQL filter" : "Filter",
    0,
    {
      failed: useSQL ? "view.status.sqlFilterFailed" : "view.status.filterFailed",
      matched: useSQL ? "view.status.sqlFilterMatched" : "view.status.filterMatched",
    },
  );
}

async function applyFilterRequest(body, label, preserveCol = selected.col, statusKeys = {}, descriptorOptions = {}) {
  if (largeRead) return applyLargeFilterRequest(body, label, preserveCol, descriptorOptions);
  if (!ensureWholeDocumentAccess()) return false;
  const activation = documentActivationVersion;
  const retainedKeys = descriptorOptions.reapplySort === false ? [] : sortKeys.map(key => ({ ...key }));
  const retainedStable = sortStable;
  const { mode, ...valueRequest } = body;
  const response = await fetch(body.mode === "values" ? "/api/filter-values" : "/api/filter", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(mode === "values" ? valueRequest : body),
  });
  const payload = await response.json();
  if (body.documentId !== documentId || activation !== documentActivationVersion) return false;
  if (!response.ok) {
    const message = payload.error ?? "unknown error";
    status.textContent = statusKeys.failed
      ? tf(statusKeys.failed, { message, ...(statusKeys.values || {}) })
      : `${label} failed: ${message}`;
    return false;
  }
  viewMapped = true;
  if (!descriptorOptions.preserveSortHistory) clearSortViewHistory();
  searchViewChanged();
  document.body.dataset.filterStreamed = String(Boolean(payload.streamed));
  if (body.mode === "values") document.body.dataset.valueFilterStreamed = String(Boolean(payload.streamed));
  clearSortState();
  const descriptor = filterDescriptorFromRequest(body, label, descriptorOptions);
  setActiveFilter(descriptor);
  await rememberRecentFilter(body, descriptor);
  if (body.documentId !== documentId || activation !== documentActivationVersion) return false;
  resetRowCache();
  selected = { row: 0, col: Math.max(0, Math.min(columns.length - 1, preserveCol)) };
  selectionAnchor = { ...selected };
  scrollY = 0;
  wheelRemainderY = 0;
  aggregateRows = [];
  sourceRowCount = payload.totalRows ?? 0;
  syncTotalRows();
  revealSelectedColumn();
  windowStart = 0;
  windowEnd = 0;
  if (retainedKeys.length) {
    if (!await applySortKeys(retainedKeys, selected.col, "", { stable: retainedStable, recordUndo: false })) return false;
  } else await maybeLoadWindow(0);
  if (body.documentId !== documentId || activation !== documentActivationVersion) return false;
  // Empty views have no window response to repaint the grid and scrollbars.
  if (!sourceRowCount) draw();
  const count = sourceRowCount.toLocaleString(localeLanguageTag());
  status.textContent = statusKeys.matched
    ? tf(statusKeys.matched, { count, ...(statusKeys.values || {}) })
    : `${label} matched ${count} rows`;
  return true;
}

function looksLikeSQLFilter(query) {
  const value = query.trim();
  return (
    /^where\s+/i.test(value) ||
    /\b(and|or|not|like|between|is|cast|try_cast|null|date|time|timestamp)\b/i.test(value) ||
    /(?:[<>=!]=|<>|[<>])/.test(value)
  );
}

function stripWherePrefix(query) {
  return query.trim().replace(/^where\s+/i, "");
}

async function sortSelectedColumn() {
  if (!documentId || columns.length === 0) return;
  await sortColumn(selected.col, !sortDescending, false);
}

async function sortActiveColumnForCommand(commandID) {
  const spec = columnSortCommands.get(commandID);
  if (!spec) return;
  const column = activeCommandColumn();
  const mode = spec.mode || (!columnMenu.hidden && columnMenuColumn === column ? columnSortMode.value : "");
  closeColumnMenu();
  await sortColumn(column, spec.descending, spec.append, mode);
}

async function sortColumn(column, descending, append, modeOverride = "") {
  if (!documentId || columns.length === 0 || !columns[column]) return;
  const nextKeys = nextSortKeys(column, descending, append, modeOverride);
  await applySortKeys(nextKeys, column);
}

async function removeLastSortKey() {
  if (!documentId || sortKeys.length <= 1) {
    status.textContent = t("view.status.removeSortKeyFirst");
    return false;
  }
  const removed = sortKeys[sortKeys.length - 1];
  const nextKeys = sortKeys.slice(0, -1).map((key) => ({ ...key }));
  if (largeRead) return applySortKeys(nextKeys, selected.col);
  const snapshot = {
    filter: activeFilter ? { ...activeFilter } : null,
    sortKeys: nextKeys,
    sortStable,
    selectedSourceCol: nextKeys[nextKeys.length - 1]?.column ?? nextKeys[0]?.column ?? selected.col,
  };
  const reset = await resetViewMappingForReplay(snapshot.selectedSourceCol);
  if (!reset) return false;
  const restored = await restoreViewSnapshot(snapshot);
  if (!restored.includes("sort")) return false;
  const removedLabel = formatSortKeysLocalized([removed]);
  const remainingLabel = formatSortKeysLocalized(nextKeys);
  document.body.dataset.sortRemovedKey = `${formatSortKeys([removed])}->${formatSortKeys(nextKeys)}`;
  document.body.dataset.sortKeyCount = String(nextKeys.length);
  status.textContent = tf("view.status.removedSortKey", {
    key: removedLabel,
    sort: remainingLabel,
  });
  renderViewChips();
  return true;
}

async function resetViewMappingForReplay(selectedSourceCol = selected.col) {
  const activation = documentActivationVersion, id = documentId;
  const response = await fetch("/api/view-clear", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ documentId }),
  });
  const payload = await response.json();
  if (activation !== documentActivationVersion || id !== documentId) return false;
  if (!response.ok) {
    status.textContent = tf("view.status.clearFailed", { message: payload.error ?? "unknown error" });
    return false;
  }
  viewMapped = false;
  searchViewChanged();
  clearSortState();
  resetRowCache();
  aggregateRows = [];
  sourceRowCount = Math.max(0, (payload.totalRows ?? 0) - dataStartRow);
  syncTotalRows();
  windowStart = 0;
  windowEnd = 0;
  const visibleCol = visibleColForSource(selectedSourceCol);
  selected = { row: 0, col: visibleCol >= 0 ? visibleCol : Math.max(0, Math.min(columns.length - 1, selected.col)) };
  selectionAnchor = { ...selected };
  scrollY = 0;
  wheelRemainderY = 0;
  await maybeLoadWindow(0);
  return true;
}

async function applySortKeys(nextKeys, selectedColumn, successMessage = "", options = {}) {
  if (!documentId || columns.length === 0 || nextKeys.length === 0) return false;
  if (largeRead) {
    if (largeReadCommandBlocked("view.sort")) return false;
    largeViewError = "";
    return largeViews.change({ documentId, generation: largeRead.generation, sortKeys: nextKeys, preserveCol: selectedColumn });
  }
  if (!ensureWholeDocumentAccess()) return false;
  const primaryKey = nextKeys[0];
  const stable = options.stable ?? sortStable;
  const replayKeys = stable ? replaySortOrder(nextKeys, sortReplayKeys) : null;
  const sortingDocumentId = documentId, sortingActivation = documentActivationVersion;
  const undoSnapshot = options.recordUndo === false ? null : captureViewSnapshot();
  const response = await fetch("/api/sort", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      documentId,
      column: primaryKey.column,
      descending: primaryKey.descending,
      numeric: primaryKey.numeric,
      mode: primaryKey.mode,
      keys: nextKeys,
      hasHeader: metadata?.dialect?.hasHeader ?? false,
      stable,
    }),
  });
  const payload = await response.json();
  if (documentId !== sortingDocumentId || documentActivationVersion !== sortingActivation) return false;
  if (!response.ok) {
    status.textContent = tf("view.status.sortFailed", { message: payload.error ?? "unknown error" });
    return false;
  }
  if (undoSnapshot) pushSortViewUndoSnapshot(undoSnapshot);
  viewMapped = true;
  searchViewChanged();
  sortKeys = nextKeys;
  sortReplayKeys = replayKeys;
  sortStable = payload.stable !== false;
  sortDescending = Boolean(primaryKey.descending);
  resetRowCache();
  selected = { row: 0, col: Math.max(0, Math.min(columns.length - 1, selectedColumn)) };
  selectionAnchor = { ...selected };
  scrollY = 0;
  wheelRemainderY = 0;
  aggregateRows = [];
  sourceRowCount = payload.totalRows ?? 0;
  syncTotalRows();
  windowStart = 0;
  windowEnd = 0;
  await maybeLoadWindow(0);
  renderViewChips();
  document.body.dataset.sortStable = String(sortStable);
  document.body.dataset.sortKeyCount = String(sortKeys.length);
  status.textContent = successMessage || tf("view.status.sorted", { sort: formatSortKeysLocalized(sortKeys) });
  return true;
}

function nextSortKeys(column, descending, append, modeOverride = "") {
  const key = sortKeyForColumn(column, descending, modeOverride);
  if (!append || sortKeys.length === 0) return [key];
  return [...sortKeys.filter((item) => item.column !== key.column), key];
}

function sortKeyForColumn(column, descending, modeOverride = "") {
  const type = columns[column]?.type ?? "string";
  const currentKey = sortKeys.find(key => key.column === sourceColFor(column));
  const mode = modeOverride || currentKey?.mode || sortModeForColumn(column, type);
  return {
    column: sourceColFor(column),
    descending,
    numeric: mode === "number",
    mode,
  };
}

function formatSortKeys(keys) {
  return keys
    .map((key) => {
      const modeLabel = key.mode && key.mode !== "auto" ? ` ${key.mode}` : "";
      return `${columnNameForSource(key.column)}${modeLabel} ${key.descending ? "descending" : "ascending"}`;
    })
    .join(", then ");
}

function sortModeLabel(mode) {
  if (!mode) return "";
  return translationOrEmpty(`sort.mode.${mode}`) || mode;
}

function formatSortKeysLocalized(keys) {
  return keys
    .map((key) => {
      const mode = sortModeLabel(key.mode);
      const modeLabel = mode ? ` ${mode}` : "";
      const direction = key.descending ? t("sort.direction.descending") : t("sort.direction.ascending");
      return `${columnNameForSource(key.column)}${modeLabel} ${direction}`;
    })
    .join(t("sort.join.then"));
}

function sortModeForColumn(column, type) {
  if (type === "integer" || type === "decimal" || columnLooksNumeric(column)) return "number";
  if (type === "date" || columnLooksDate(column)) return "date";
  return "auto";
}

function columnLooksNumeric(column) {
  let inspected = 0;
  let numeric = 0;
  for (let row = 0; row < Math.min(totalRows, 80); row++) {
    const value = valueAt(row, column);
    if (value == null || String(value).trim() === "") continue;
    inspected++;
    if (Number.isFinite(Number(normalizeNumericForSort(value)))) numeric++;
  }
  return inspected > 0 && numeric === inspected;
}

function columnLooksDate(column) {
  let inspected = 0;
  let dates = 0;
  for (let row = 0; row < Math.min(totalRows, 80); row++) {
    const value = valueAt(row, column);
    const normalized = normalizeNumericForSort(value);
    if (!normalized) continue;
    inspected++;
    if (Number.isFinite(Date.parse(normalized))) dates++;
  }
  return inspected > 0 && dates === inspected;
}

function normalizeNumericForSort(value) {
  return String(value ?? "")
    .trim()
    .replace(/[０-９]/g, (digit) => String.fromCharCode(digit.charCodeAt(0) - 0xff10 + 0x30))
    .replace(/．/g, ".")
    .replace(/－/g, "-")
    .replace(/＋/g, "+")
    .replace(/[，,]/g, "");
}

async function filterActiveColumnForCommand(commandID) {
  const spec = columnFilterCommands.get(commandID);
  if (!spec) return;
  if (spec.kind === "value") {
    await filterColumnBySelectedValue();
    return;
  }
  await filterColumnBlank(spec.kind === "blank");
}

async function filterColumnBySelectedValue(column = activeCommandColumn()) {
  closeColumnMenu();
  if (!documentId || !columns[column]) return;
  let value = valueAt(selected.row, column);
  if (cellDisplayTruncated(selected.row, column)) {
    commandInput.value = "";
    await applyFilterRequest({ documentId, column: sourceColFor(column),
      queryCell: { ...queryIdentity(largeView), row: selected.row, column: sourceColFor(column) } },
    `Filtered ${columns[column].name}`, column);
    return;
  }
  if (value === "") {
    status.textContent = t("view.status.selectedBlank");
    return;
  }
  const columnName = columns[column].name;
  commandInput.value = value;
  await applyFilterRequest(
    { documentId, query: value, column: sourceColFor(column) },
    `Filtered ${columnName}`,
    column,
    {
      failed: "view.status.filterFailed",
      matched: "view.status.columnFilterMatched",
      values: { column: columnName },
    },
  );
}

async function filterSelectedCellValue() {
  if (!documentId || !columns[selected.col]) return;
  await filterColumnBySelectedValue(selected.col);
}

async function filterColumnBlank(showBlank, column = activeCommandColumn()) {
  closeColumnMenu();
  if (!documentId || !columns[column]) return;
  const expression = `c${sourceColFor(column) + 1} ${showBlank ? "=" : "<>"} ''`;
  const columnName = columns[column].name;
  commandInput.value = `where ${expression}`;
  await applyFilterRequest(
    { documentId, mode: "sql", expression },
    showBlank ? `Blank ${columnName}` : `Non-blank ${columnName}`,
    column,
    {
      failed: "view.status.sqlFilterFailed",
      matched: showBlank ? "view.status.blankFilterMatched" : "view.status.nonblankFilterMatched",
      values: { column: columnName },
    },
  );
}

async function applyColumnValueChecklist() {
  if (largeRead) {
    const job = largeColumnValues;
    if (!job || !currentLargeValues(job) || !job.identity) return;
    const values = [...job.selected].filter(value => value !== "");
    const body = { documentId, mode: "values", column: job.column, values, includeBlank: job.selected.has(""), excludeValues: job.all };
    const column = columnMenuColumn;
    closeColumnMenu();
    await applyFilterRequest(body, t("view.filter"), column);
    return;
  }
  if (!ensureWholeDocumentAccess()) return;
  const column = columnMenuColumn;
  if (!documentId || !columns[column]) return;
  const checked = Array.from(columnMenuValues.querySelectorAll("input:checked"));
  if (!checked.length) {
    status.textContent = t("view.status.chooseValueFilter");
    return;
  }
  const values = [];
  let includeBlank = false;
  for (const input of checked) {
    if (input.dataset.blank === "true") {
      includeBlank = true;
    } else {
      values.push(input.value);
    }
  }
  closeColumnMenu();
  commandInput.value = `${columns[column].name} values`;
  const sourceCol = sourceColFor(column);
  await applyFilterRequest({ documentId, mode: "values", column: sourceCol, values, includeBlank }, "Value filter", column,
    { failed: "view.status.valueFilterFailed", matched: "view.status.valueFilterMatched", values: { column: columns[column].name } });
}

async function clearView() {
  const activation = documentActivationVersion, id = documentId;
  if (largeRead) {
    if (largeReadControl || largeRead.state === "stale") return;
    largeViewError = "";
    await largeViews.change({ documentId, generation: largeRead.generation, preserveCol: selected.col });
    return;
  }
  if (!ensureWholeDocumentAccess()) return;
  if (!documentId) return;
  const response = await fetch("/api/view-clear", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ documentId }),
  });
  const payload = await response.json();
  if (activation !== documentActivationVersion || id !== documentId) return;
  if (!response.ok) {
    status.textContent = tf("view.status.clearFailed", { message: payload.error ?? "unknown error" });
    return;
  }
  viewMapped = false;
  clearSortViewHistory();
  searchViewChanged();
  clearSortState();
  clearActiveFilter();
  hiddenSourceColumns = new Set();
  applyHiddenColumns();
  saveHiddenColumnsState();
  resetRowCache();
  aggregateRows = [];
  sourceRowCount = Math.max(0, (payload.totalRows ?? 0) - dataStartRow);
  syncTotalRows();
  windowStart = 0;
  windowEnd = 0;
  selected = { row: 0, col: Math.max(0, Math.min(columns.length - 1, selected.col)) };
  selectionAnchor = { ...selected };
  scrollY = 0;
  wheelRemainderY = 0;
  await maybeLoadWindow(0);
  status.textContent = t("view.status.cleared");
}

async function undoCurrentDocument() {
  if (!documentId) return;
  const action = localizedEditAction("edit.undo", "Undo");
  if (!ensureEditable(action)) return;
  if (await undoSortView()) return;
  const response = await fetch("/api/undo", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ documentId }),
  });
  const payload = await response.json();
  if (!response.ok) {
    status.textContent = localizedEditFailed(action, payload.error ?? "unknown error");
    return;
  }
  applyMutationPayload(payload, localizedEditStatus("appliedRows", {
    action,
    rows: formatCount(payload.totalRows ?? 0),
  }));
}

async function redoCurrentDocument() {
  if (!documentId) return;
  const action = localizedEditAction("edit.redo", "Redo");
  if (!ensureEditable(action)) return;
  if (await redoSortView()) return;
  const response = await fetch("/api/redo", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ documentId }),
  });
  const payload = await response.json();
  if (!response.ok) {
    status.textContent = localizedEditFailed(action, payload.error ?? "unknown error");
    return;
  }
  applyMutationPayload(payload, localizedEditStatus("appliedRows", {
    action,
    rows: formatCount(payload.totalRows ?? 0),
  }));
}

function cutSelectedRow() {
  if (!documentId) return;
  if (!ensureEditable(localizedEditAction("row.cut", "Cut Row"))) return;
  const rowSelection = selectedRowsForStructure();
  if (!rowSelection) return;
  setStructureClipboard("row", rowSelection.sourceRows, true);
  const count = rowSelection.sourceRows.length;
  status.textContent = localizedEditStatus("cutForPaste", { unit: localizedEditUnit("row", count) });
}

async function pasteRowFromClipboard(options = {}) {
  if (!documentId) return;
  if (!ensureEditable(localizedEditAction("row.paste", "Paste Row"))) return;
  if (aggregateRowAt(selected.row)) {
    status.textContent = t("edit.status.aggregateRowsViewOnly");
    return;
  }
  const clipboard = structureClipboardFor("row");
  if (!clipboard) {
    status.textContent = t("edit.status.copyOrCutRowFirst");
    updateCommandState();
    return;
  }
  const placement = options.placement || "before-active";
  const targetRow = placement === "after-selection" ? selectedRowPasteAfterTarget() : selectedSourceRow();
  if (targetRow == null) return;
  const sources = clipboard.sources ?? [clipboard.source];
  const action = clipboard.cut
    ? placement === "after-selection" ? localizedEditAction("row.moveDown", "Move row below") : localizedEditAction("row.moveDown", "Move row")
    : placement === "after-selection" ? localizedEditAction("row.pasteBelow", "Paste row below") : localizedEditAction("row.paste", "Paste row");
  status.textContent = localizedEditRunning(action);
  const response = await fetch("/api/row/paste", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      documentId,
      sourceRow: sources[0],
      sourceRows: sources,
      targetRow,
      cut: clipboard.cut,
    }),
  });
  const payload = await response.json();
  if (!response.ok) {
    status.textContent = localizedEditFailed(action, payload.error ?? "unknown error");
    return;
  }
  const changed = payload.changed ?? 0;
  const count = sources.length;
  const unit = localizedEditUnit("row", count);
  const message = changed > 0
    ? (clipboard.cut
      ? localizedEditStatus("moved", { unit })
      : localizedEditStatus("pasted", { unit, suffix: placement === "after-selection" ? t("edit.status.belowSuffix") : "" }))
    : localizedEditStatus("pasteNoChange", { kind: localizedEditKind("row") });
  applyMutationPayload(payload, message);
  document.body.dataset.structurePaste = `row:${clipboard.cut ? "cut" : "copy"}:${placement}:${sources.join(",")}->${targetRow}`;
  if (clipboard.cut) clearStructureClipboard();
}

async function insertSelectedRow() {
  if (aggregateRowAt(selected.row)) {
    status.textContent = t("edit.status.aggregateRowsViewOnly");
    return;
  }
  await mutateStructure("/api/row/insert", { row: selectedSourceRow() }, localizedEditAction("row.insert", "Inserted row"));
}

async function deleteSelectedRow() {
  if (removeSelectedAggregateRow()) return;
  await mutateStructure("/api/row/delete", { row: selectedSourceRow() }, localizedEditAction("row.delete", "Deleted row"));
}

async function hideSelectedRow() {
  if (!documentId) return;
  const action = localizedEditAction("row.hide", "Hide Row");
  if (!ensureEditable(action)) return;
  if (aggregateRowAt(selected.row)) {
    status.textContent = t("edit.status.aggregateRowsViewOnly");
    return;
  }
  status.textContent = localizedEditRunning(action);
  const response = await fetch("/api/row/hide", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ documentId, row: selectedSourceRow() }),
  });
  const payload = await response.json();
  if (!response.ok) {
    status.textContent = localizedEditFailed(action, payload.error ?? "unknown error");
    return;
  }
  viewMapped = true;
  searchViewChanged();
  resetRowCache();
  aggregateRows = [];
  sourceRowCount = payload.totalRows ?? Math.max(0, sourceRowCount - (payload.changed ?? 0));
  syncTotalRows();
  selected = { row: Math.max(0, Math.min(totalRows - 1, selected.row)), col: selected.col };
  selectionAnchor = { ...selected };
  windowStart = 0;
  windowEnd = 0;
  await maybeLoadWindow(selected.row);
  status.textContent = payload.changed ? t("edit.status.rowHidden") : t("edit.status.rowAlreadyHidden");
}

async function showAllRows() {
  if (!documentId) return;
  const action = localizedEditAction("row.showAll", "Show All Rows");
  const previous = sourceRowCount;
  const response = await fetch("/api/view-clear", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ documentId }),
  });
  const payload = await response.json();
  if (!response.ok) {
    status.textContent = localizedEditFailed(action, payload.error ?? "unknown error");
    return;
  }
  viewMapped = false;
  searchViewChanged();
  clearSortState();
  clearActiveFilter();
  resetRowCache();
  aggregateRows = [];
  sourceRowCount = Math.max(0, (payload.totalRows ?? 0) - dataStartRow);
  syncTotalRows();
  windowStart = 0;
  windowEnd = 0;
  selected = { row: Math.max(0, Math.min(sourceRowCount - 1, selected.row)), col: selected.col };
  selectionAnchor = { ...selected };
  scrollY = 0;
  wheelRemainderY = 0;
  await maybeLoadWindow(0);
  const restored = Math.max(0, sourceRowCount - previous);
  document.body.dataset.rowShowAll = `${previous}->${sourceRowCount}`;
  document.body.dataset.rowShowAllRestored = String(restored);
  status.textContent = restored > 0
    ? localizedEditStatus("restoredHiddenRows", { unit: localizedEditUnit("row", restored) })
    : t("edit.status.allRowsAlreadyShown");
}

async function moveSelectedRow(delta) {
  if (!documentId) return;
  if (!ensureEditable(delta < 0 ? localizedEditAction("row.moveUp", "Move Row Up") : localizedEditAction("row.moveDown", "Move Row Down"))) return;
  if (aggregateRowAt(selected.row)) {
    status.textContent = t("edit.status.aggregateRowsViewOnly");
    return;
  }
  const previousRow = selected.row;
  const label = delta < 0 ? localizedEditAction("row.moveUp", "Moved row up") : localizedEditAction("row.moveDown", "Moved row down");
  status.textContent = localizedEditRunning(label);
  const response = await fetch("/api/row/move", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ documentId, row: selectedSourceRow(), delta }),
  });
  const payload = await response.json();
  if (!response.ok) {
    status.textContent = localizedEditFailed(label, payload.error ?? "unknown error");
    return;
  }
  const changed = payload.changed ?? 0;
  applyMutationPayload(payload, changed > 0 ? label : localizedEditStatus("atEdge", { kind: localizedEditKind("row") }));
  if (changed > 0) {
    selected = { row: Math.max(0, Math.min(totalRows - 1, previousRow + delta)), col: selected.col };
    selectionAnchor = { ...selected };
    draw();
    status.textContent = label;
  }
}

async function moveRowToDisplay(sourceDisplayRow, targetDisplayRow, source = "command") {
  if (!documentId) return;
  if (!ensureEditable(localizedEditAction("row.moveDown", "Move Row"))) return;
  if (viewMapped) {
    document.body.dataset.rowDragReorder = `${sourceDisplayRow}->${targetDisplayRow}:blocked`;
    status.textContent = t("edit.status.clearViewBeforeDraggingRows");
    draw();
    return;
  }
  if (aggregateRowAt(sourceDisplayRow) || aggregateRowAt(targetDisplayRow)) {
    status.textContent = t("edit.status.aggregateRowsViewOnly");
    return;
  }
  const sourceRow = sourceRowForDisplayRow(sourceDisplayRow, localizedEditAction("row.moveDown", "Move Row"));
  const targetRow = sourceRowForDisplayRow(targetDisplayRow, localizedEditAction("row.moveDown", "Move Row"));
  if (sourceRow == null || targetRow == null) return;
  const delta = targetRow - sourceRow;
  const label = localizedEditStatus("movedRowTo", {
    from: formatCount(sourceDisplayRow + 1),
    to: formatCount(targetDisplayRow + 1),
  });
  if (delta === 0) {
    document.body.dataset.rowDragReorder = `${sourceDisplayRow}->${targetDisplayRow}:cancel`;
    status.textContent = localizedEditStatus("atTarget", { kind: localizedEditKind("row") });
    draw();
    return;
  }
  status.textContent = localizedEditRunning(label);
  const response = await fetch("/api/row/move", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ documentId, row: sourceRow, delta }),
  });
  const payload = await response.json();
  if (!response.ok) {
    status.textContent = localizedEditFailed(label, payload.error ?? "unknown error");
    return;
  }
  const changed = payload.changed ?? 0;
  applyMutationPayload(payload, changed > 0 ? label : localizedEditStatus("atEdge", { kind: localizedEditKind("row") }));
  if (changed > 0) {
    const movedRow = Math.max(0, Math.min(sourceRowCount - 1, targetDisplayRow));
    selected = { row: movedRow, col: 0 };
    selectionAnchor = { row: movedRow, col: Math.max(0, columns.length - 1) };
    document.body.dataset.rowDragReorder = `${sourceDisplayRow}->${movedRow}:moved`;
    document.body.dataset.rowDragSource = source;
    document.body.dataset.rowDragPhysical = `${sourceRow}->${targetRow}`;
    draw();
    status.textContent = label;
  }
}

async function insertSelectedColumn() {
  await mutateStructure("/api/column/insert", { col: sourceColFor(selected.col) }, localizedEditAction("column.insert", "Inserted column"));
}

async function deleteSelectedColumn() {
  await mutateStructure("/api/column/delete", { col: sourceColFor(selected.col) }, localizedEditAction("column.delete", "Deleted column"));
}

function cutSelectedColumn() {
  if (!documentId) return;
  if (!ensureEditable(localizedEditAction("column.cut", "Cut Column"))) return;
  if (!columns[selected.col]) {
    status.textContent = t("edit.status.selectColumnFirst");
    return;
  }
  const sourceCols = selectedColumnsForStructure();
  if (!sourceCols) return;
  setStructureClipboard("column", sourceCols, true);
  const count = sourceCols.length;
  status.textContent = localizedEditStatus("cutForPaste", { unit: localizedEditUnit("column", count) });
}

async function pasteColumnFromClipboard(options = {}) {
  if (!documentId) return;
  if (!ensureEditable(localizedEditAction("column.paste", "Paste Column"))) return;
  if (!columns[selected.col]) {
    status.textContent = t("edit.status.selectColumnFirst");
    return;
  }
  const clipboard = structureClipboardFor("column");
  if (!clipboard) {
    status.textContent = t("edit.status.copyOrCutColumnFirst");
    updateCommandState();
    return;
  }
  const placement = options.placement || "before-active";
  const targetCol = placement === "after-selection" ? selectedColumnPasteRightTarget() : sourceColFor(selected.col);
  if (targetCol == null) return;
  const sources = clipboard.sources ?? [clipboard.source];
  const action = clipboard.cut
    ? placement === "after-selection" ? localizedEditAction("column.moveRight", "Move column right") : localizedEditAction("column.moveRight", "Move column")
    : placement === "after-selection" ? localizedEditAction("column.pasteRight", "Paste column right") : localizedEditAction("column.paste", "Paste column");
  status.textContent = localizedEditRunning(action);
  const response = await fetch("/api/column/paste", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      documentId,
      sourceCol: sources[0],
      sourceCols: sources,
      targetCol,
      cut: clipboard.cut,
    }),
  });
  const payload = await response.json();
  if (!response.ok) {
    status.textContent = localizedEditFailed(action, payload.error ?? "unknown error");
    return;
  }
  const changed = payload.changed ?? 0;
  const count = sources.length;
  const unit = localizedEditUnit("column", count);
  const message = changed > 0
    ? (clipboard.cut
      ? localizedEditStatus("moved", { unit })
      : localizedEditStatus("pasted", { unit, suffix: placement === "after-selection" ? t("edit.status.rightSuffix") : "" }))
    : localizedEditStatus("pasteNoChange", { kind: localizedEditKind("column") });
  applyMutationPayload(payload, message);
  document.body.dataset.structurePaste = `column:${clipboard.cut ? "cut" : "copy"}:${placement}:${sources.join(",")}->${targetCol}`;
  if (clipboard.cut) clearStructureClipboard();
}

function hideSelectedColumn() {
  if (!documentId || columns.length <= 1) {
    status.textContent = columns.length <= 1 ? t("edit.status.cannotHideLastColumn") : t("edit.status.openCsvFirst");
    return;
  }
  if (!ensureEditable(localizedEditAction("column.hide", "Hide Column"))) return;
  const sourceCol = sourceColFor(selected.col);
  hiddenSourceColumns.add(sourceCol);
  applyHiddenColumns();
  saveHiddenColumnsState();
  const nextCol = Math.max(0, Math.min(columns.length - 1, selected.col));
  selected = { row: selected.row, col: nextCol };
  selectionAnchor = { ...selected };
  closeColumnMenu();
  draw();
  updateInspector();
  status.textContent = localizedEditStatus("columnHidden", { column: columnNameForSource(sourceCol) });
}

function showAllHiddenColumns() {
  if (!documentId) return;
  const count = hiddenSourceColumns.size;
  if (count === 0) {
    status.textContent = t("edit.status.noHiddenColumns");
    return;
  }
  const sourceCol = sourceColFor(selected.col);
  hiddenSourceColumns = new Set();
  applyHiddenColumns();
  saveHiddenColumnsState();
  const visibleCol = visibleColForSource(sourceCol);
  selected = {
    row: Math.max(0, Math.min(totalRows - 1, selected.row)),
    col: visibleCol >= 0 ? visibleCol : Math.max(0, Math.min(columns.length - 1, selected.col)),
  };
  selectionAnchor = { ...selected };
  closeColumnMenu();
  draw();
  updateInspector();
  status.textContent = localizedEditStatus("restoredHiddenColumns", { unit: localizedEditUnit("column", count) });
}

async function moveSelectedColumn(delta) {
  if (!documentId) return;
  const previousCol = selected.col;
  const label = delta < 0 ? localizedEditAction("column.moveLeft", "Moved column left") : localizedEditAction("column.moveRight", "Moved column right");
  await moveColumnToVisible(previousCol, Math.max(0, Math.min(columns.length - 1, previousCol + delta)), "command", label);
}

async function moveColumnToVisible(sourceVisibleCol, targetVisibleCol, source = "command", labelOverride = "") {
  if (!documentId) return;
  if (!ensureEditable(localizedEditAction("column.moveRight", "Move Column"))) return;
  if (!columns[sourceVisibleCol] || !columns[targetVisibleCol]) {
    status.textContent = t("edit.status.selectColumnFirst");
    return;
  }
  const sourceCol = sourceColFor(sourceVisibleCol);
  const targetCol = sourceColFor(targetVisibleCol);
  const delta = targetCol - sourceCol;
  const label = labelOverride || localizedEditStatus("movedColumnTo", {
    from: formatCount(sourceVisibleCol + 1),
    to: formatCount(targetVisibleCol + 1),
  });
  if (delta === 0) {
    document.body.dataset.columnDragReorder = `${sourceVisibleCol}->${targetVisibleCol}:cancel`;
    status.textContent = localizedEditStatus("atTarget", { kind: localizedEditKind("column") });
    draw();
    return;
  }
  status.textContent = localizedEditRunning(label);
  const response = await fetch("/api/column/move", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ documentId, col: sourceCol, delta }),
  });
  const payload = await response.json();
  if (!response.ok) {
    status.textContent = localizedEditFailed(label, payload.error ?? "unknown error");
    return;
  }
  const changed = payload.changed ?? 0;
  applyMutationPayload(payload, changed > 0 ? label : localizedEditStatus("atEdge", { kind: localizedEditKind("column") }));
  if (changed > 0) {
    const movedCol = Math.max(0, Math.min(columns.length - 1, targetVisibleCol));
    selected = { row: 0, col: movedCol };
    selectionAnchor = { row: Math.max(0, sourceRowCount - 1), col: movedCol };
    document.body.dataset.columnDragReorder = `${sourceVisibleCol}->${movedCol}:moved`;
    document.body.dataset.columnDragSource = source;
    document.body.dataset.columnDragPhysical = `${sourceCol}->${targetCol}`;
    draw();
    status.textContent = label;
  }
}

async function transposeCurrentDocument() {
  const ranges = activeSelectionRanges();
  if (ranges.length > 1) {
    if (transposeSelectedRanges(ranges)) return;
    return;
  }
  if (ranges.length === 1 && rangeCellCount(ranges[0]) > 1) {
    if (transposeSelectedRange(ranges[0])) return;
    return;
  }
  const plan = wholeTableTransposePlan();
  if (!plan) return;
  if (plan.cells > transposeMaxCells || plan.cells >= transposeConfirmThresholdCells) {
    openTransposeConfirmPanel(plan);
    return;
  }
  await runWholeTableTranspose(plan);
}

function wholeTableTransposePlan() {
  if (!documentId) return null;
  if (!ensureEditable(t("transpose.action.table"))) return null;
  const rows = Math.max(0, sourceRowCount + dataStartRow);
  const columnsCount = Math.max(
    columns.length,
    allColumns.length,
    metadata?.dialect?.estimatedColumns || 0,
  );
  const cells = rows * columnsCount;
  return {
    rows,
    columns: columnsCount,
    cells,
    blocked: cells > transposeMaxCells,
  };
}

function openTransposeConfirmPanel(plan) {
  if (!transposeConfirmPanel || !plan) return;
  pendingWholeTranspose = plan;
  const cells = formatCount(plan.cells);
  const rows = formatCount(plan.rows);
  const columnsCount = formatCount(plan.columns);
  transposeConfirmSummary.textContent = tf("transpose.summary", { rows, columns: columnsCount });
  transposeConfirmDetail.textContent = t("transpose.detail");
  transposeConfirmWarning.textContent = plan.blocked
    ? tf("transpose.warningBlocked", { cells, limit: formatCount(transposeMaxCells) })
    : tf("transpose.warningLarge", { cells });
  confirmTransposeButton.disabled = plan.blocked;
  transposeConfirmPanel.hidden = false;
  document.body.dataset.transposeConfirm = plan.blocked ? `blocked:${plan.cells}` : `open:${plan.cells}`;
  status.textContent = t(plan.blocked ? "transpose.status.tooLarge" : "transpose.status.confirm");
  (plan.blocked ? cancelTransposeConfirmButton : confirmTransposeButton).focus();
}

function closeTransposeConfirmPanel() {
  if (!transposeConfirmPanel || transposeConfirmPanel.hidden) return;
  transposeConfirmPanel.hidden = true;
  pendingWholeTranspose = null;
  document.body.dataset.transposeConfirm = "closed";
  canvas.focus();
}

async function confirmWholeTableTranspose() {
  const plan = pendingWholeTranspose;
  closeTransposeConfirmPanel();
  if (!plan || plan.blocked) return;
  await runWholeTableTranspose(plan);
}

async function runWholeTableTranspose(plan = wholeTableTransposePlan()) {
  if (!plan) return;
  document.body.dataset.transposeConfirm = `run:${plan.cells}`;
  await mutateStructure("/api/transpose", { maxCells: transposeMaxCells }, t("transpose.action.table"));
}

function transposeSelectedRange(range, maxCells = 100_000) {
  if (!documentId || !range) return false;
  if (!ensureEditable(t("transpose.action.selection"))) return true;
  const plan = buildSelectionTransposePlan(range, maxCells);
  if (!plan) return true;
  if (!plan.edits.length) {
    status.textContent = t("transpose.status.noSelectionChange");
    document.body.dataset.transposeSelection = `${plan.rowCount}x${plan.colCount}->${plan.colCount}x${plan.rowCount}:0`;
    return true;
  }
  applySelectionTransposePlans(
    [plan],
    tf("transpose.status.selected", {
      rows: formatCount(plan.rowCount),
      columns: formatCount(plan.colCount),
    }),
  );
  return true;
}

function transposeSelectedRanges(ranges, maxCells = 100_000) {
  if (!documentId || !Array.isArray(ranges) || ranges.length === 0) return false;
  if (!ensureEditable(t("transpose.action.selection"))) return true;
  const cellCount = ranges.reduce((count, range) => count + rangeCellCount(range), 0);
  if (cellCount > maxCells) {
    status.textContent = tf("transpose.status.selectionLimit", { cells: formatCount(cellCount), limit: formatCount(maxCells) });
    return true;
  }
  const plans = [];
  for (const range of ranges) {
    if (rangeCellCount(range) <= 1) {
      status.textContent = t("transpose.status.rangeTooSmall");
      return true;
    }
    const plan = buildSelectionTransposePlan(range, maxCells);
    if (!plan) return true;
    plans.push(plan);
  }
  for (let i = 0; i < plans.length; i++) {
    for (let j = i + 1; j < plans.length; j++) {
      if (rangesOverlap(plans[i].unionRange, plans[j].unionRange)) {
        status.textContent = t("transpose.status.overlap");
        document.body.dataset.transposeSelection = `multi:${plans.length}:overlap`;
        return true;
      }
    }
  }
  const edits = plans.flatMap((plan) => plan.edits);
  if (!edits.length) {
    status.textContent = t("transpose.status.noSelectionChange");
    document.body.dataset.transposeSelection = `multi:${plans.length}:0`;
    return true;
  }
  applySelectionTransposePlans(
    plans,
    tf("transpose.status.multiSelected", { ranges: formatCount(plans.length), cells: formatCount(edits.length) }),
  );
  return true;
}

function buildSelectionTransposePlan(range, maxCells = 100_000) {
  if (range.endRow >= sourceRowCount) {
    status.textContent = t("edit.status.aggregateRowsViewOnly");
    return null;
  }
  const rowCount = range.endRow - range.startRow + 1;
  const colCount = range.endCol - range.startCol + 1;
  const cellCount = rowCount * colCount;
  if (cellCount > maxCells) {
    status.textContent = tf("transpose.status.selectionLimit", { cells: formatCount(cellCount), limit: formatCount(maxCells) });
    return null;
  }
  const targetEndRow = range.startRow + colCount - 1;
  const targetEndCol = range.startCol + rowCount - 1;
  if (targetEndRow >= sourceRowCount && viewMapped) {
    status.textContent = t("transpose.status.filteredRows");
    return null;
  }
  const transposeSourceCols = new Map();
  const maxExistingSourceCol = Math.max(-1, ...allColumns.map((column) => column.sourceCol));
  for (let col = range.startCol; col <= Math.max(range.endCol, targetEndCol); col++) {
    const sourceCol = col < columns.length
      ? sourceColFor(col)
      : maxExistingSourceCol + (col - columns.length) + 1;
    transposeSourceCols.set(col, sourceCol);
  }
  const sourceMatrix = [];
  for (let row = range.startRow; row <= range.endRow; row++) {
    if (sourceRowForDisplayRow(row, t("transpose.action.selection")) == null) return null;
    const values = [];
    for (let col = range.startCol; col <= range.endCol; col++) {
      values.push(valueAt(row, col));
    }
    sourceMatrix.push(values);
  }
  const edits = [];
  const unionEndRow = Math.max(range.endRow, targetEndRow);
  const unionEndCol = Math.max(range.endCol, targetEndCol);
  for (let row = range.startRow; row <= unionEndRow; row++) {
    const sourceRow = sourceRowForDisplayRow(row, t("transpose.action.selection"));
    if (sourceRow == null) return null;
    for (let col = range.startCol; col <= unionEndCol; col++) {
      const inSource = row <= range.endRow && col <= range.endCol;
      const inTarget = row <= targetEndRow && col <= targetEndCol;
      if (!inSource && !inTarget) continue;
      const nextValue = inTarget
        ? sourceMatrix[col - range.startCol]?.[row - range.startRow] ?? ""
        : "";
      const sourceCol = transposeSourceCols.get(col) ?? sourceColFor(col);
      if (valueAtSourceColumn(row, sourceCol) === nextValue) continue;
      edits.push({ row: sourceRow, col: sourceCol, value: nextValue });
    }
  }
  return {
    range,
    targetRange: { startRow: range.startRow, endRow: targetEndRow, startCol: range.startCol, endCol: targetEndCol },
    unionRange: { startRow: range.startRow, endRow: unionEndRow, startCol: range.startCol, endCol: unionEndCol },
    rowCount,
    colCount,
    edits,
  };
}

function applySelectionTransposePlans(plans, message) {
  const edits = plans.flatMap((plan) => plan.edits);
  const [firstPlan] = plans;
  if (!firstPlan || !edits.length) return;
  ensureSourceRowsForEdits(edits);
  ensureSourceColumnsForEdits(edits);
  selected = { row: firstPlan.targetRange.startRow, col: firstPlan.targetRange.startCol };
  selectionAnchor = { row: firstPlan.targetRange.endRow, col: firstPlan.targetRange.endCol };
  setSmartSelectionRanges(plans.slice(1).map((plan) => plan.targetRange));
  autoFitColumnsForEdits(edits);
  syncCellValueAfterEdit();
  const summaries = plans.map((plan) => `${plan.rowCount}x${plan.colCount}->${plan.colCount}x${plan.rowCount}`);
  document.body.dataset.transposeSelection = plans.length === 1
    ? `${summaries[0]}:${edits.length}`
    : `multi:${plans.length}:${summaries.join(";")}:${edits.length}`;
  submitCellEdits(
    edits,
    Math.min(...plans.map((plan) => plan.range.startRow)),
    message,
  );
}

function sourceRowForDisplayRow(row, action) {
  const sourceRow = rowSource.get(row);
  if (viewMapped && sourceRow == null) {
    status.textContent = tf("edit.status.loadFilteredRowsAction", { action });
    return null;
  }
  return sourceRow ?? row + dataStartRow;
}

async function toggleHeaderRow() {
  if (!documentId || !metadata) return;
  if (!ensureEditable(localizedEditAction("table.toggleHeaderRow", "Toggle Header Row"))) return;
  const hasHeader = !Boolean(metadata.dialect?.hasHeader);
  const label = hasHeader ? t("edit.status.headerEnabled") : t("edit.status.headerDisabled");
  status.textContent = localizedEditRunning(label);
  const response = await fetch("/api/header-mode", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ documentId, hasHeader }),
  });
  const payload = await response.json();
  if (!response.ok) {
    status.textContent = localizedEditFailed(localizedEditAction("table.toggleHeaderRow", "Toggle Header Row"), payload.error ?? "unknown error");
    return;
  }
  applyMutationPayload(payload, label);
  document.body.dataset.headerMode = hasHeader ? "header" : "no-header";
}

async function dedupeRows() {
  if (!documentId) return;
  const action = localizedEditAction("table.dedupeRows", "Remove Duplicate Rows");
  if (!ensureEditable(action)) return;
  status.textContent = localizedEditRunning(action);
  const response = await fetch("/api/dedupe-rows", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ documentId }),
  });
  const payload = await response.json();
  if (!response.ok) {
    status.textContent = localizedEditFailed(action, payload.error ?? "unknown error");
    return;
  }
  const removed = payload.changed ?? 0;
  applyMutationPayload(
    payload,
    removed > 0
      ? localizedEditStatus("removedDuplicateRows", { count: formatCount(removed) })
      : t("edit.status.noDuplicateRows"),
  );
}

async function dedupeColumns() {
  if (!documentId) return;
  const action = localizedEditAction("table.dedupeColumns", "Remove Duplicate Columns");
  if (!ensureEditable(action)) return;
  status.textContent = localizedEditRunning(action);
  const response = await fetch("/api/dedupe-columns", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ documentId }),
  });
  const payload = await response.json();
  if (!response.ok) {
    status.textContent = localizedEditFailed(action, payload.error ?? "unknown error");
    return;
  }
  const removed = payload.changed ?? 0;
  applyMutationPayload(
    payload,
    removed > 0
      ? localizedEditStatus("removedDuplicateColumns", { count: formatCount(removed) })
      : t("edit.status.noDuplicateColumns"),
  );
}

async function transformSelectedText(mode, label) {
  if (!documentId) return;
  if (!ensureEditable(label)) return;
  const cells = selectedCellsForTransform();
  if (!cells) return;
  status.textContent = localizedTransformStatus("running", label);
  const response = await fetch("/api/text-transform", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ documentId, mode, cells }),
  });
  const payload = await response.json();
  if (!response.ok) {
    status.textContent = localizedTransformStatus("failed", label, { message: payload.error ?? "unknown error" });
    return;
  }
  const changed = payload.changed ?? 0;
  applyMutationPayload(
    payload,
    changed > 0
      ? localizedTransformStatus("changed", label, { count: formatCount(changed) })
      : localizedTransformStatus("noChange", label),
  );
}

async function transformColumnTextForCommand(commandID) {
  const spec = columnTextTransformCommands.get(commandID);
  if (!spec) return;
  await transformColumnText(spec.mode, localizedCommandLabel(commandID, spec.label));
}

async function transformColumnText(mode, label, column = activeTransformColumn()) {
  closeColumnMenu();
  if (!documentId || !columns[column]) return;
  if (!ensureEditable(label)) return;
  const sourceCol = sourceColFor(column);
  status.textContent = localizedTransformStatus("running", label);
  const response = await fetch("/api/text-transform", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ documentId, mode, column: sourceCol }),
  });
  const payload = await response.json();
  if (!response.ok) {
    status.textContent = localizedTransformStatus("failed", label, { message: payload.error ?? "unknown error" });
    return;
  }
  const changed = payload.changed ?? 0;
  document.body.dataset.columnTransform = `${sourceCol}:${mode}:${changed}`;
  document.body.dataset.columnTransformStreamed = String(Boolean(payload.streamed));
  applyMutationPayload(
    payload,
    changed > 0
      ? localizedTransformStatus("changed", label, { count: formatCount(changed) })
      : localizedTransformStatus("noChange", label),
  );
}

function activeTransformColumn() {
  return activeCommandColumn();
}

function activeCommandColumn() {
  return columnMenuColumn >= 0 ? columnMenuColumn : selected.col;
}

function syncColumnTransformCommand() {
  const mode = columnTransformMode?.value || "trim";
  const commandID = columnTextTransformCommandByMode.get(mode) || "text.column.trim";
  if (columnTransformApply) columnTransformApply.dataset.command = commandID;
  return commandID;
}

async function swapSelectedCells() {
  if (!documentId) return;
  const action = localizedCellAction("cell.swap", "Swap Cells");
  if (!ensureEditable(action)) return;
  if (selectionCellCount() !== 2) {
    status.textContent = t("cell.status.selectTwoToSwap");
    return;
  }
  const cells = selectedCellsForTransform(2);
  if (!cells) return;
  const range = normalizedSelection();
  await runCellTool("/api/cells/swap", {
    cells,
    activeRow: range.startRow,
    activeCol: range.startCol,
    label: action,
  });
}

async function swapCellWithNeighbor(direction) {
  if (!documentId) return;
  const label = swapNeighborLabel(direction);
  if (!ensureEditable(label)) return;
  const origin = { row: selected.row, col: selected.col };
  if (selected.row >= sourceRowCount) {
    status.textContent = t("edit.status.aggregateRowsViewOnly");
    return;
  }
  const target = swapNeighborTarget(direction);
  if (!target) {
    status.textContent = localizedCellStatus("noAdjacent", { action: label });
    return;
  }
  const activeSourceRow = sourceRowForDisplayRow(selected.row, label);
  if (activeSourceRow == null) return;
  const targetSourceRow = sourceRowForDisplayRow(target.row, label);
  if (targetSourceRow == null) return;
  const activeSourceCol = sourceColFor(selected.col);
  const targetSourceCol = sourceColFor(target.col);
  await runCellTool("/api/cells/swap", {
    cells: [
      { row: activeSourceRow, col: activeSourceCol },
      { row: targetSourceRow, col: targetSourceCol },
    ],
    activeRow: target.row,
    activeCol: target.col,
    label,
  });
  document.body.dataset.cellSwapNeighbor = `${direction}:${origin.row}:${origin.col}->${target.row}:${target.col}`;
}

function swapNeighborTarget(direction) {
  switch (direction) {
    case "up":
      return selected.row > 0 ? { row: selected.row - 1, col: selected.col } : null;
    case "down":
      return selected.row + 1 < sourceRowCount ? { row: selected.row + 1, col: selected.col } : null;
    case "left":
      return selected.col > 0 ? { row: selected.row, col: selected.col - 1 } : null;
    case "right":
      return selected.col + 1 < columns.length ? { row: selected.row, col: selected.col + 1 } : null;
    default:
      return null;
  }
}

function swapNeighborLabel(direction) {
  return {
    up: localizedCellAction("cell.swapUp", "Swap Cell Up"),
    down: localizedCellAction("cell.swapDown", "Swap Cell Down"),
    left: localizedCellAction("cell.swapLeft", "Swap Cell Left"),
    right: localizedCellAction("cell.swapRight", "Swap Cell Right"),
  }[direction] ?? localizedCellAction("cell.swap", "Swap Cell");
}

async function joinSelectedCells(direction = "horizontal") {
  if (!documentId) return;
  const vertical = direction === "vertical";
  const title = vertical ? localizedCellAction("cell.joinVertical", "Join Cells Vertically") : localizedCellAction("cell.joinHorizontal", "Join Cells");
  if (!ensureEditable(title)) return;
  if (selectionCellCount() < 2) {
    status.textContent = t(vertical ? "cell.status.selectTwoToJoinVertical" : "cell.status.selectTwoToJoin");
    return;
  }
  const cells = selectedCellsForTransform();
  if (!cells) return;
  const range = normalizedSelection();
  const separator = selectedCellSeparator();
  await runCellTool("/api/cells/join", {
    cells,
    separator,
    direction,
    activeRow: vertical ? range.startRow : selected.row,
    activeCol: vertical ? selected.col : range.startCol,
    label: title,
  });
}

async function splitActiveCell(direction = "horizontal") {
  if (!documentId) return;
  const vertical = direction === "vertical";
  const title = vertical ? localizedCellAction("cell.splitVertical", "Split Cell Vertically") : localizedCellAction("cell.splitHorizontal", "Split Cell");
  if (!ensureEditable(title)) return;
  const separator = selectedCellSeparator();
  const request = {
    cells: [{ row: selectedSourceRow(), col: sourceColFor(selected.col) }],
    separator,
    direction,
    activeRow: selected.row,
    activeCol: selected.col,
    label: title,
  };
  const result = await runCellTool("/api/cells/split", request);
  if (result?.ok || !result?.error) return;
  const conflict = parseSplitOverwriteConflict(result.error);
  if (conflict) {
    openSplitOverwriteConfirmPanel(
      request,
      {
        sourceRow: selected.row + 1,
        sourceCol: selected.col + 1,
        separator,
        sourceValue: valueAt(selected.row, selected.col),
        direction,
        conflict,
      },
    );
    return;
  }
}

function parseSplitOverwriteConflict(error) {
  const message = String(error ?? "").trim();
  const prefix = "split would overwrite row ";
  if (!message.startsWith(prefix)) return null;
  const body = message.slice(prefix.length);
  const location = body.match(/^(\d+), column (\d+)/);
  if (!location) return null;
  const row = Number.parseInt(location[1], 10);
  const col = Number.parseInt(location[2], 10);
  if (!Number.isFinite(row) || !Number.isFinite(col)) return null;
  const additionalMatch = message.match(/ and (\d+) more;/);
  const additional = additionalMatch ? Number.parseInt(additionalMatch[1], 10) : 0;
  return {
    row,
    col,
    additional: Number.isFinite(additional) ? additional : 0,
  };
}

function splitCellPreviewParts(value, separator) {
  return String(value ?? "").split(separator);
}

function splitWarningMessage(conflictCount, firstRow, firstCol, direction) {
  const directionLabel = direction === "vertical" ? t("cell.split.directionVertical") : t("cell.split.directionHorizontal");
  const unit = t(conflictCount === 1 ? "cell.split.conflictCell" : "cell.split.conflictCells");
  const location = firstRow && firstCol
    ? tf("cell.split.warningLocation", { row: formatCount(firstRow), column: formatCount(firstCol) })
    : t("cell.split.warningNoLocation");
  return tf("cell.split.warning", {
    direction: directionLabel,
    count: formatCount(conflictCount),
    unit,
    location,
  });
}

function splitConflictLocation(row, col) {
  return tf("cell.split.location", {
    row: formatCount(row),
    column: formatCount(col),
  });
}

function openSplitOverwriteConfirmPanel(request, preview) {
  if (!splitConfirmPanel || !request) return;
  pendingSplitTool = { ...request };
  const sourceRow = preview?.sourceRow || selected.row + 1;
  const sourceCol = preview?.sourceCol || selected.col + 1;
  const separator = printableCellSeparator(request.separator);
  const sourceParts = splitCellPreviewParts(preview?.sourceValue ?? valueAt(selected.row, selected.col), request.separator);
  const conflictInfo = preview?.conflict;
  const conflictCount = conflictInfo ? 1 + (conflictInfo.additional || 0) : 1;
  const firstConflict = conflictInfo ? splitConflictLocation(conflictInfo.row, conflictInfo.col) : null;
  splitConfirmSummary.textContent = t(request.direction === "vertical" ? "cell.split.summaryVertical" : "cell.split.summaryHorizontal");
  splitConfirmDetail.textContent = tf("cell.split.detail", {
    row: formatCount(sourceRow),
    column: formatCount(sourceCol),
    separator,
    count: formatCount(sourceParts.length),
  });
  splitConfirmWarning.textContent = conflictInfo
    ? `${splitWarningMessage(conflictCount, conflictInfo.row, conflictInfo.col, request.direction)}${conflictInfo.additional > 0 ? tf("cell.split.moreConflicts", {
      count: formatCount(conflictInfo.additional),
      unit: t(conflictInfo.additional === 1 ? "cell.split.conflictCell" : "cell.split.conflictCells"),
      location: firstConflict,
    }) : ""}`
    : t("cell.split.review");
  splitConfirmPanel.hidden = false;
  status.textContent = conflictInfo
    ? tf("cell.split.statusBlockedCount", { count: formatCount(conflictCount) })
    : t("cell.split.statusBlocked");
  confirmSplitConfirmButton.focus();
}

function closeSplitOverwriteConfirmPanel() {
  if (!splitConfirmPanel || splitConfirmPanel.hidden) return;
  splitConfirmPanel.hidden = true;
  pendingSplitTool = null;
  canvas.focus();
}

async function confirmSplitOverwrite() {
  const pending = pendingSplitTool;
  closeSplitOverwriteConfirmPanel();
  if (!pending) return;
  await runCellTool("/api/cells/split", {
    ...pending,
    allowOverwrite: true,
  });
}

function autoFillSelection(direction) {
  if (!documentId) return;
  const label = autoFillLabel(direction);
  if (!ensureEditable(label)) return;
  const range = normalizedSelection();
  if (range.endRow >= sourceRowCount) {
    status.textContent = t("edit.status.aggregateRowsViewOnly");
    return;
  }
  const axisLength = direction === "left" || direction === "right"
    ? range.endCol - range.startCol + 1
    : range.endRow - range.startRow + 1;
  if (axisLength < 2 || selectionCellCount() < 2) {
    status.textContent = localizedCellStatus("autoFillSelectTwo", { action: label });
    return;
  }
  if (selectionCellCount() > 50_000) {
    status.textContent = localizedCellStatus("autoFillLimit", { action: label, limit: formatCount(50_000) });
    return;
  }
  const edits = autoFillEdits(range, direction);
  if (!edits) return;
  if (!edits.length) {
    document.body.dataset.autoFillPreview = `${direction}:0`;
    status.textContent = localizedCellNoChange(label);
    return;
  }
  document.body.dataset.autoFillPreview = `${direction}:${edits.length}`;
  windowGeneration++;
  applyEditsToLoadedRows(edits);
  autoFitColumnsForEdits(edits);
  syncCellValueAfterEdit();
  submitCellEdits(edits, range.startRow, localizedCellChanged(label, edits.length));
}

function autoFillLabel(direction) {
  return {
    down: localizedCellAction("cell.fillDown", "Fill Down"),
    right: localizedCellAction("cell.fillRight", "Fill Right"),
    up: localizedCellAction("cell.fillUp", "Fill Up"),
    left: localizedCellAction("cell.fillLeft", "Fill Left"),
  }[direction] ?? localizedCellAction("cell.fillDown", "Auto-fill");
}

function autoFillEdits(range, direction) {
  const edits = [];
  if (direction === "down" || direction === "up") {
    const rowsInOrder = direction === "up"
      ? descendingIndexes(range.startRow, range.endRow)
      : ascendingIndexes(range.startRow, range.endRow);
    if (!ensureRowsLoaded(rowsInOrder, autoFillLabel(direction))) return null;
    for (let col = range.startCol; col <= range.endCol; col++) {
      const sourceCol = sourceColFor(col);
      const values = rowsInOrder.map((row) => valueAt(row, col));
      const filled = autoFillSeries(values);
      rowsInOrder.forEach((row, index) => {
        queueAutoFillEdit(edits, row, sourceCol, filled[index]);
      });
    }
    return edits;
  }

  const colsInOrder = direction === "left"
    ? descendingIndexes(range.startCol, range.endCol)
    : ascendingIndexes(range.startCol, range.endCol);
  const rowsInOrder = ascendingIndexes(range.startRow, range.endRow);
  if (!ensureRowsLoaded(rowsInOrder, autoFillLabel(direction))) return null;
  for (const row of rowsInOrder) {
    const values = colsInOrder.map((col) => valueAt(row, col));
    const filled = autoFillSeries(values);
    colsInOrder.forEach((col, index) => {
      queueAutoFillEdit(edits, row, sourceColFor(col), filled[index]);
    });
  }
  return edits;
}

function ascendingIndexes(start, end) {
  return Array.from({ length: Math.max(0, end - start + 1) }, (_, index) => start + index);
}

function descendingIndexes(start, end) {
  return ascendingIndexes(start, end).reverse();
}

function ensureRowsLoaded(displayRows, action) {
  for (const row of displayRows) {
    if (!rows.has(row)) {
      maybeLoadWindow(row);
      status.textContent = localizedCellStatus("loadRows", { action });
      return false;
    }
    if (viewMapped && rowSource.get(row) == null) {
      status.textContent = localizedCellStatus("loadFilteredRows", { action });
      return false;
    }
  }
  return true;
}

function queueAutoFillEdit(edits, displayRow, sourceCol, value) {
  const record = rows.get(displayRow) ?? [];
  const nextValue = String(value ?? "");
  if ((record[sourceCol] ?? "") === nextValue) return;
  while (record.length <= sourceCol) record.push("");
  record[sourceCol] = nextValue;
  rows.set(displayRow, record);
  edits.push({
    row: rowSource.get(displayRow) ?? displayRow + dataStartRow,
    col: sourceCol,
    value: nextValue,
  });
}

function autoFillSeries(values) {
  if (values.length <= 1) return values.map((value) => String(value ?? ""));
  const seed = leadingAutoFillSeed(values);
  if (!seed.length) return values.map((value) => String(value ?? ""));
  const numeric = numericAutoFill(seed, values.length);
  if (numeric) return numeric;
  const dates = dateAutoFill(seed, values.length);
  if (dates) return dates;
  const named = namedSequenceAutoFill(seed, values.length);
  if (named) return named;
  const numberedText = numberedTextAutoFill(seed, values.length);
  if (numberedText) return numberedText;
  return Array.from({ length: values.length }, (_, index) => seed[index % seed.length]);
}

function leadingAutoFillSeed(values) {
  const seed = [];
  for (const value of values) {
    const text = String(value ?? "");
    if (text === "") break;
    seed.push(text);
  }
  return seed.length ? seed : [];
}

function numericAutoFill(seed, length) {
  const numbers = seed.map(parseAutoFillNumber);
  if (numbers.some((value) => value == null)) return null;
  const step = numbers.length >= 2 ? numbers[1] - numbers[0] : 0;
  const decimals = Math.max(...seed.map(decimalPlaces));
  return Array.from({ length }, (_, index) => formatAutoFillNumber(numbers[0] + step * index, decimals));
}

function parseAutoFillNumber(value) {
  const text = String(value ?? "").trim();
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(text)) return null;
  const number = Number(text);
  return Number.isFinite(number) ? number : null;
}

function decimalPlaces(value) {
  const match = String(value ?? "").trim().match(/\.(\d+)$/);
  return match ? match[1].length : 0;
}

function formatAutoFillNumber(value, decimals) {
  if (decimals > 0) return value.toFixed(decimals);
  return String(Number.isInteger(value) ? value : Number(value.toFixed(12)));
}

function dateAutoFill(seed, length) {
  const dates = seed.map(parseISODate);
  if (dates.some((value) => value == null)) return null;
  const stepDays = dates.length >= 2
    ? Math.round((dates[1] - dates[0]) / 86_400_000)
    : 1;
  return Array.from({ length }, (_, index) => {
    const date = new Date(dates[0] + stepDays * index * 86_400_000);
    return date.toISOString().slice(0, 10);
  });
}

function parseISODate(value) {
  const text = String(value ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  const [year, month, day] = text.split("-").map(Number);
  const time = Date.parse(`${text}T00:00:00Z`);
  if (!Number.isFinite(time)) return null;
  const date = new Date(time);
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() + 1 !== month ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return time;
}

const autoFillNamedSequences = [
  ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"],
  ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"],
  ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"],
  ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"],
];

function namedSequenceAutoFill(seed, length) {
  for (const sequence of autoFillNamedSequences) {
    const matches = seed.map((value) => namedSequenceMatch(value, sequence));
    if (matches.some((match) => !match)) continue;
    const step = matches.length >= 2
      ? positiveModulo(matches[1].index - matches[0].index, sequence.length)
      : 1;
    const consistent = matches.every((match, index) =>
      match.index === positiveModulo(matches[0].index + step * index, sequence.length),
    );
    if (!consistent) continue;
    const sample = matches[0].text;
    return Array.from({ length }, (_, index) =>
      applyNamedSequenceCase(sequence[positiveModulo(matches[0].index + step * index, sequence.length)], sample),
    );
  }
  return null;
}

function namedSequenceMatch(value, sequence) {
  const text = String(value ?? "").trim();
  if (!text) return null;
  const index = sequence.findIndex((candidate) => candidate.toLowerCase() === text.toLowerCase());
  return index >= 0 ? { index, text } : null;
}

function positiveModulo(value, size) {
  return ((value % size) + size) % size;
}

function applyNamedSequenceCase(value, sample) {
  if (sample === sample.toUpperCase()) return value.toUpperCase();
  if (sample === sample.toLowerCase()) return value.toLowerCase();
  return value;
}

function numberedTextAutoFill(seed, length) {
  const parsed = seed.map((value) => String(value).match(/^(.*?)(-?\d+)(\D*)$/));
  if (parsed.some((match) => !match)) return null;
  const [firstPrefix, firstSuffix] = [parsed[0][1], parsed[0][3]];
  if (parsed.some((match) => match[1] !== firstPrefix || match[3] !== firstSuffix)) return null;
  const numbers = parsed.map((match) => Number(match[2]));
  if (numbers.some((value) => !Number.isFinite(value))) return null;
  const step = numbers.length >= 2 ? numbers[1] - numbers[0] : 1;
  const width = Math.max(...parsed.map((match) => match[2].replace("-", "").length));
  return Array.from({ length }, (_, index) => {
    const value = numbers[0] + step * index;
    const sign = value < 0 ? "-" : "";
    const digits = String(Math.abs(value)).padStart(width, "0");
    return `${firstPrefix}${sign}${digits}${firstSuffix}`;
  });
}

window.__opencsvAutoFillSeries = autoFillSeries;

async function runCellTool(endpoint, options) {
  status.textContent = localizedCellRunning(options.label);
  delete document.body.dataset.cellToolFailed;
  if (options.separator !== undefined) {
    document.body.dataset.cellToolEndpoint = endpoint;
    document.body.dataset.cellToolDirection = options.direction ?? "";
    document.body.dataset.cellToolSeparator = printableCellSeparator(options.separator);
  }
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      documentId,
      cells: options.cells,
      separator: options.separator,
      direction: options.direction,
      allowOverwrite: options.allowOverwrite === true,
    }),
  });
  const payload = await response.json();
  if (!response.ok) {
    const error = payload.error ?? "unknown error";
    document.body.dataset.cellToolFailed = `${endpoint}:${error}`;
    status.textContent = localizedCellFailed(options.label, error);
    return { ok: false, error, status: response.status, endpoint, payload };
  }
  const changed = payload.changed ?? 0;
  const message = changed > 0 ? localizedCellChanged(options.label, changed) : localizedCellNoChange(options.label);
  applyMutationPayload(payload, message);
  selected = {
    row: Math.max(0, Math.min(totalRows - 1, options.activeRow)),
    col: Math.max(0, Math.min(columns.length - 1, options.activeCol)),
  };
  selectionAnchor = { ...selected };
  draw();
  status.textContent = message;
  return { ok: true, payload, endpoint };
}

async function mutateStructure(endpoint, body, label) {
  if (!documentId) return;
  if (!ensureEditable(label)) return;
  status.textContent = localizedEditRunning(label);
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ documentId, ...body }),
  });
  const payload = await response.json();
  if (!response.ok) {
    status.textContent = localizedEditFailed(label, payload.error ?? "unknown error");
    return;
  }
  applyMutationPayload(payload, localizedEditStatus("appliedRows", {
    action: label,
    rows: formatCount(payload.totalRows ?? 0),
  }));
}

async function saveCurrentDocument() {
  await saveDocumentToPath("", { saveAs: false });
}

function openSaveAsDialog() {
  if (!documentId) {
    status.textContent = t("saveAs.status.openCsv");
    return;
  }
  if (!ensureEditable(t("file.saveAs"))) return;
  saveAsPath.value = suggestedSaveAsPath();
  saveAsPanel.hidden = false;
  saveAsPath.focus();
  saveAsPath.select();
}

function closeSaveAsDialog() {
  saveAsPanel.hidden = true;
  canvas.focus();
}

async function openRestoreBackupPanel() {
  if (!documentId) {
    status.textContent = t("restore.status.openCsv");
    return;
  }
  if (!ensureEditable(t("restore.title"))) return;
  restoreBackupPanel.hidden = false;
  renderRestoreBackupMessage(t("restore.status.loading"));
  await loadRestoreBackups();
}

function closeRestoreBackupPanel() {
  restoreBackupPanel.hidden = true;
  canvas.focus();
}

function renderRestoreBackupMessage(message) {
  restoreBackupList.replaceChildren(emptyPaletteNode(message));
}

async function loadRestoreBackups() {
  if (!documentId) return;
  const response = await fetch(`/api/backups?id=${encodeURIComponent(documentId)}`);
  const payload = await response.json();
  if (!response.ok) {
    document.body.dataset.backupCount = "0";
    renderRestoreBackupMessage(tf("restore.status.failedBackups", { message: payload.error ?? "unknown error" }));
    return;
  }
  const backups = Array.isArray(payload.backups) ? payload.backups : [];
  document.body.dataset.backupCount = String(backups.length);
  renderRestoreBackupList(backups);
}

function renderRestoreBackupList(backups) {
  restoreBackupList.replaceChildren();
  if (!backups.length) {
    renderRestoreBackupMessage(t("restore.status.noBackups"));
    return;
  }
  for (const backup of backups) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "restore-backup-item";
    button.dataset.backupPath = backup.path ?? "";
    const detail = document.createElement("div");
    const name = document.createElement("strong");
    name.textContent = backup.name || fileNameFromPath(backup.path || t("restore.backupFallback"));
    const path = document.createElement("span");
    path.textContent = backup.path ?? "";
    detail.append(name, path);
    const meta = document.createElement("span");
    meta.className = "restore-backup-meta";
    meta.textContent = `${formatBackupSize(backup.sizeBytes)} · ${formatBackupTime(backup.modTimeUnixNano)}`;
    button.append(detail, meta);
    button.addEventListener("click", () => restoreBackup(backup.path));
    restoreBackupList.append(button);
  }
  restoreBackupList.querySelector(".restore-backup-item")?.focus();
}

async function restoreBackup(path) {
  if (!documentId || !path) return;
  if (!ensureEditable(t("restore.title"))) return;
  const backupName = fileNameFromPath(path);
  status.textContent = tf("restore.status.restoring", { name: backupName });
  const response = await fetch("/api/restore-backup", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ documentId, path }),
  });
  const payload = await response.json();
  if (!response.ok) {
    status.textContent = tf("restore.status.failed", { message: payload.error ?? "unknown error" });
    return;
  }
  document.body.dataset.backupRestored = path;
  applyMutationPayload(payload, tf("restore.status.restored", { name: backupName, rows: formatCount(payload.totalRows ?? 0) }));
  closeRestoreBackupPanel();
}

function updateExternalChangePanel() {
  const conflict = Boolean(dirty);
  externalChangeTitle.textContent = conflict ? t("externalChange.title.conflict") : t("externalChange.title.changed");
  externalChangeMessage.textContent = conflict
    ? t("externalChange.message.conflict")
    : t("externalChange.message.changed");
  compareExternalChangeButton.hidden = !metadata?.path;
  saveAsExternalChangeButton.hidden = !conflict;
  overwriteExternalChangeButton.hidden = !conflict;
  reloadExternalChangeButton.textContent = conflict ? t("externalChange.reloadFromDisk") : t("externalChange.refreshFromDisk");
  reloadExternalChangeButton.title = conflict ? t("externalChange.reloadTitle.conflict") : t("externalChange.reloadTitle.changed");
}

function openExternalChangePanel() {
  if (!documentId || !externalFileChanged) return;
  updateExternalChangePanel();
  externalChangePanel.hidden = false;
  reloadExternalChangeButton.focus();
}

function closeExternalChangePanel() {
  if (!externalChangePanel.hidden) externalChangePanel.hidden = true;
  externalChangePanelDismissed = true;
  canvas.focus();
}

function saveAsExternalChange() {
  externalChangePanel.hidden = true;
  openSaveAsDialog();
}

async function overwriteExternalChangeOnDisk() {
  if (!documentId || !externalFileChanged) return;
  document.body.dataset.externalOverwrite = "confirm";
  await saveDocumentToPath("", { allowExternalOverwrite: true });
  if (!externalFileChanged) {
    externalChangePanel.hidden = true;
    document.body.dataset.externalOverwrite = "saved";
  }
}

async function compareExternalChangeWithDisk() {
  if (!documentId || !metadata?.path || !externalFileChanged) return;
  const sourceColumns = (allColumns.length ? allColumns : columns).map((column) => column.sourceCol);
  status.textContent = t("externalChange.status.preparingCompare");
  const response = await fetch("/api/export-view", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      documentId,
      columns: sourceColumns,
      format: "csv",
      fullDocument: true,
    }),
  });
  const blob = await response.blob();
  const text = await blob.text();
  if (!response.ok) {
    status.textContent = tf("externalChange.status.compareFailed", { message: errorFromResponseText(text) });
    return;
  }
  leftDiffPath.value = metadata.path;
  rightDiffPath.value = "";
  diffRightText.value = text;
  diffRightText.dataset.source = "local-document";
  setDiffRightTextMode(true);
  externalChangePanel.hidden = true;
  document.body.dataset.externalChangeCompare = dirty ? "dirty" : "clean";
  document.body.dataset.externalChangeCompareRows = response.headers.get("X-Opencsv-Rows") || "";
  openDiffPanel();
  await runDiffCompare();
}

async function reloadExternalChangeFromDisk() {
  if (!documentId || !externalFileChanged) return;
  const discardDirty = Boolean(dirty);
  status.textContent = discardDirty
    ? t("externalChange.status.reloadingDiscard")
    : t("externalChange.status.refreshing");
  const refreshed = await refreshCurrentDocument({ discardDirty, manual: true });
  if (refreshed) {
    externalChangePanel.hidden = true;
    externalChangePanelDismissed = false;
  } else {
    updateExternalChangePanel();
  }
}

function suggestedSaveAsPath() {
  if (activeFileEntry?.detail === "temporary upload") {
    return `/tmp/${activeFileEntry?.name || "opencsv-output.csv"}`;
  }
  const current = metadata?.path || activeFileEntry?.detail || pathInput.value.trim() || "/tmp/output.csv";
  const dot = current.lastIndexOf(".");
  const slash = Math.max(current.lastIndexOf("/"), current.lastIndexOf("\\"));
  if (dot > slash) return `${current.slice(0, dot)} copy${current.slice(dot)}`;
  return `${current} copy`;
}

async function confirmSaveAs() {
  const path = saveAsPath.value.trim();
  if (!path) {
    status.textContent = t("saveAs.status.enterPath");
    saveAsPath.focus();
    return;
  }
  await saveDocumentToPath(path, { saveAs: true });
}

async function saveDocumentToPath(path = "", options = {}) {
  if (!documentId) {
    status.textContent = t("saveAs.status.openServe");
    return;
  }
  const saveAction = options.saveAs ? t("file.saveAs") : t("file.save");
  if (!ensureEditable(saveAction)) return;
  if (!path && activeFileEntry?.sourceKind && activeFileEntry.sourceKind !== "file") {
    openSaveAsDialog();
    return;
  }
  const draftIDBeforeSave = dirtyDraftID();
  status.textContent = options.saveAs ? tf("saveAs.status.savingAs", { path }) : t("saveAs.status.saving");
  const response = await fetch("/api/save", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      documentId,
      path,
      backup: true,
      allowExternalOverwrite: Boolean(options.allowExternalOverwrite),
    }),
  });
  const payload = await response.json();
  if (!response.ok) {
    const message = payload.error ?? "unknown error";
    if (String(message).includes("file changed on disk")) {
      externalFileChanged = true;
      externalChangePanelDismissed = false;
      document.body.dataset.externalSaveBlocked = "changed";
      updateExternalChangePanel();
      openExternalChangePanel();
      status.textContent = t("externalChange.status.saveBlocked");
      return;
    }
    status.textContent = tf("saveAs.status.failed", { action: saveAction, message });
    return;
  }
  dirty = false;
  await clearDirtyDraft(draftIDBeforeSave);
  externalFileChanged = false;
  if (payload.path) {
    metadata = metadata ? { ...metadata, path: payload.path } : metadata;
    pathInput.value = payload.path;
    updateFileList(fileNameFromPath(payload.path), payload.path, totalRows, { remember: true, documentId, sourceKind: "file" });
    delete document.body.dataset.openSourceKind;
    updateFormatRulePlaceholder(payload.path);
    delete document.body.dataset.newFile;
  } else {
    updateFileList(activeFileEntry?.name || fileNameFromPath(metadata?.path || ""), activeFileEntry?.detail || metadata?.path || "", totalRows, { documentId });
  }
  if (options.saveAs) closeSaveAsDialog();
  status.textContent = payload.backupPath
    ? tf("saveAs.status.savedBackup", { path: payload.path, backup: payload.backupPath })
    : tf("saveAs.status.saved", { path: payload.path });
  await checkFileStatus(false);
}

async function toggleReadOnly() {
  if (!ensureWholeDocumentAccess()) return;
  if (!documentId) return;
  const next = !readOnly;
  const response = await fetch("/api/read-only", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ documentId, readOnly: next }),
  });
  const payload = await response.json();
  if (!response.ok) {
    status.textContent = tf("format.status.readOnlyFailed", { message: payload.error ?? "unknown error" });
    return;
  }
  readOnly = Boolean(payload.readOnly);
  updateFileList(activeFileEntry?.name || fileNameFromPath(metadata?.path || ""), activeFileEntry?.detail || metadata?.path || "", totalRows, { documentId });
  updateFormatStatus();
  updateInspector();
  updateCommandState();
  status.textContent = readOnly ? t("format.status.readOnlyEnabled") : t("format.status.readOnlyDisabled");
  draw();
}

async function checkFileStatus(autoRefresh = true) {
  if (!documentId) return;
  if (largeRead) { await pollLargeRead(); return; }
  const requestedDocumentId = documentId;
  const activation = documentActivationVersion;
  try {
    const response = await fetch(`/api/file-status?id=${encodeURIComponent(requestedDocumentId)}`);
    const payload = await response.json();
    if (requestedDocumentId !== documentId || activation !== documentActivationVersion) return;
    if (!response.ok) throw new Error(payload.error ?? "status failed");
    readOnly = Boolean(payload.readOnly);
    const wasChanged = externalFileChanged;
    externalFileChanged = Boolean(payload.changedExternally);
    if (!externalFileChanged) {
      externalChangePanelDismissed = false;
    }
    if (externalFileChanged && autoRefresh && autoRefreshMode === "clean" && !dirty && canAutoRefreshCleanExternalChange()) {
      await refreshCurrentDocument();
      return;
    }
    if (externalFileChanged && autoRefresh && !wasChanged) {
      externalChangePanelDismissed = false;
      if (dirty) {
        status.textContent = t("externalChange.status.changedDirty");
        if (!externalChangePanelDismissed) openExternalChangePanel();
      } else {
        status.textContent = autoRefreshMode === "notify"
          ? t("externalChange.status.changedNotify")
          : t("externalChange.status.changed");
      }
    }
    updateFormatStatus();
    updateCommandState();
  } catch (error) {
    if (requestedDocumentId !== documentId || activation !== documentActivationVersion) return;
    externalStatus.textContent = t("externalChange.status.failed");
  }
}

function canAutoRefreshCleanExternalChange() {
  return !viewMapped || Boolean(activeFilter?.expression) || sortKeys.length > 0;
}

async function refreshCurrentDocument(options = {}) {
  if (!ensureWholeDocumentAccess()) return false;
  if (!documentId) return;
  const viewSnapshot = options.discardDirty || options.preserveView === false ? null : captureViewSnapshot();
  const response = await fetch("/api/refresh", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ documentId, discardDirty: Boolean(options.discardDirty) }),
  });
  const payload = await response.json();
  if (!response.ok) {
    externalFileChanged = true;
    const message = tf("externalChange.status.refreshFailed", { message: payload.error ?? "unknown error" });
    updateFormatStatus();
    draw();
    status.textContent = message;
    return false;
  }
  const session = payload.session;
  if (!session?.document) return false;
  metadata = session.document.metadata;
  readOnly = Boolean(session.readOnly);
  externalFileChanged = false;
  externalChangePanelDismissed = false;
  loadDocument(session.document);
  dirty = Boolean(session.dirty);
  updateFileList(session.displayName || fileNameFromPath(metadata.path), metadata.path, totalRows, {
    documentId,
    sourceKind: session.sourceKind,
  });
  const restoredView = await restoreViewSnapshot(viewSnapshot);
  updateFormatStatus();
  updateInspector();
  updateCommandState();
  draw();
  const label = options.manual ? t("externalChange.status.refreshedManual") : t("externalChange.status.refreshedAuto");
  status.textContent = restoredView.length
    ? tf("externalChange.status.restoredViews", { label, views: restoredView.join(" and ") })
    : label;
  return true;
}

function captureViewSnapshot() {
  if (!documentId) return null;
  return {
    filter: activeFilter ? { ...activeFilter } : null,
    sortKeys: sortKeys.map((key) => ({ ...key })),
    replayKeys: sortReplayKeys?.map(key => ({ ...key })) ?? null,
    sortStable,
    selectedSourceCol: columns[selected.col]?.sourceCol ?? selected.col,
  };
}

function cloneViewSnapshot(snapshot) {
  if (!snapshot) return null;
  return {
    filter: snapshot.filter ? { ...snapshot.filter } : null,
    sortKeys: (snapshot.sortKeys ?? []).map((key) => ({ ...key })),
    ...(Object.hasOwn(snapshot, "replayKeys") ? { replayKeys: snapshot.replayKeys?.map(key => ({ ...key })) ?? null } : {}),
    sortStable: snapshot.sortStable !== false,
    selectedSourceCol: Number.isInteger(snapshot.selectedSourceCol) ? snapshot.selectedSourceCol : selected.col,
  };
}

function clearSortViewHistory() {
  sortViewUndoStack = [];
  sortViewRedoStack = [];
  document.body.dataset.sortViewUndoDepth = "0";
  document.body.dataset.sortViewRedoDepth = "0";
}

function clearSortState() {
  sortDescending = false;
  sortKeys = [];
  sortReplayKeys = [];
  document.body.dataset.sortKeyCount = "0";
}

function pushSortViewUndoSnapshot(snapshot) {
  const cloned = cloneViewSnapshot(snapshot);
  if (!cloned) return;
  sortViewUndoStack.push(cloned);
  if (sortViewUndoStack.length > 20) sortViewUndoStack.shift();
  sortViewRedoStack = [];
  document.body.dataset.sortViewUndoDepth = String(sortViewUndoStack.length);
  document.body.dataset.sortViewRedoDepth = "0";
}

async function restoreViewHistorySnapshot(snapshot) {
  if (!documentId || !snapshot) return false;
  const selectedSourceCol = Number.isInteger(snapshot.selectedSourceCol) ? snapshot.selectedSourceCol : selected.col;
  const reset = await resetViewMappingForReplay(selectedSourceCol);
  if (!reset) return false;
  if (!snapshot.filter?.expression) clearActiveFilter();
  await restoreViewSnapshot(snapshot);
  renderViewChips();
  return true;
}

async function undoSortView() {
  if (!sortViewUndoStack.length) return false;
  const current = cloneViewSnapshot(captureViewSnapshot());
  const target = sortViewUndoStack.pop();
  const restored = await restoreViewHistorySnapshot(target);
  if (!restored) {
    sortViewUndoStack.push(target);
    return true;
  }
  if (current) sortViewRedoStack.push(current);
  document.body.dataset.sortViewUndo = `${sortViewUndoStack.length}:${sortViewRedoStack.length}`;
  document.body.dataset.sortViewUndoDepth = String(sortViewUndoStack.length);
  document.body.dataset.sortViewRedoDepth = String(sortViewRedoStack.length);
  status.textContent = t("view.status.sortUndo");
  return true;
}

async function redoSortView() {
  if (!sortViewRedoStack.length) return false;
  const current = cloneViewSnapshot(captureViewSnapshot());
  const target = sortViewRedoStack.pop();
  const restored = await restoreViewHistorySnapshot(target);
  if (!restored) {
    sortViewRedoStack.push(target);
    return true;
  }
  if (current) sortViewUndoStack.push(current);
  document.body.dataset.sortViewRedo = `${sortViewUndoStack.length}:${sortViewRedoStack.length}`;
  document.body.dataset.sortViewUndoDepth = String(sortViewUndoStack.length);
  document.body.dataset.sortViewRedoDepth = String(sortViewRedoStack.length);
  status.textContent = t("view.status.sortRedo");
  return true;
}

async function restoreViewSnapshot(snapshot) {
  if (!documentId || !snapshot) {
    document.body.dataset.refreshViewRestored = "";
    return [];
  }
  const restored = [];
  const selectedSourceCol = Number.isInteger(snapshot.selectedSourceCol)
    ? snapshot.selectedSourceCol
    : selected.col;
  if (snapshot.filter?.expression) {
    const body = storedFilterBody(snapshot.filter);
    if (!body) return [];
    const preserveCol = visibleColForSource(selectedSourceCol);
    const filterRestored = await applyFilterRequest(
      { documentId, ...body },
      "Restored filter",
      preserveCol >= 0 ? preserveCol : selected.col,
      {},
      { preserveSortHistory: true, reapplySort: false },
    );
    if (filterRestored) {
      setActiveFilter(snapshot.filter);
      restored.push("filter");
    } else return [];
  }
  const resolvedSortKeys = (snapshot.replayKeys ?? snapshot.sortKeys ?? [])
    .map((key) => ({
      column: Number(key.column),
      descending: Boolean(key.descending),
      numeric: Boolean(key.numeric || key.mode === "number"),
      mode: key.mode || (key.numeric ? "number" : "auto"),
    }))
    .filter((key) => Number.isInteger(key.column) && key.column >= 0 && key.column < allColumns.length);
  if (resolvedSortKeys.length) {
    const visibleCol = visibleColForSource(resolvedSortKeys[0].column);
    const sortRestored = await applySortKeys(
      resolvedSortKeys,
      visibleCol >= 0 ? visibleCol : Math.max(0, Math.min(columns.length - 1, selected.col)),
      "Restored sort",
      { stable: snapshot.sortStable !== false, recordUndo: false },
    );
    if (sortRestored) {
      if (Object.hasOwn(snapshot, "replayKeys")) {
        sortKeys = snapshot.sortKeys.map(key => ({ ...key }));
        sortReplayKeys = snapshot.replayKeys?.map(key => ({ ...key })) ?? null;
        document.body.dataset.sortKeyCount = String(sortKeys.length);
        renderViewChips();
      }
      restored.push("sort");
    }
  }
  document.body.dataset.refreshViewRestored = restored.join(",");
  return restored;
}

function startFileStatusChecks() {
  if (fileStatusTimer) clearInterval(fileStatusTimer);
  fileStatusTimer = 0;
  startLargeReadChecks();
  if (largeRead) return;
  fileStatusTimer = window.setInterval(() => checkFileStatus(true), 5000);
}

function startSQLProgress() {
  if (activeSQLController) activeSQLController.abort();
  activeSQLController = new AbortController();
  if (sqlProgressTimer) window.clearInterval(sqlProgressTimer);
  sqlProgressStartedAt = performance.now();
  sqlProgressEventCount = 0;
  runSqlButton.disabled = true;
  cancelSqlButton.hidden = false;
  cancelSqlButton.disabled = false;
  document.body.dataset.sqlProgress = "running";
  document.body.dataset.sqlElapsedMs = "0";
  document.body.dataset.sqlProgressEvents = "0";
  document.body.dataset.sqlProgressPhase = "";
  document.body.dataset.sqlProgressRows = "0";
  document.body.dataset.sqlProgressSource = "";
  document.body.dataset.sqlLoadedRows = "0";
  document.body.dataset.sqlProgressSources = "0";
  updateSQLProgressStatus();
  sqlProgressTimer = window.setInterval(updateSQLProgressStatus, 250);
  return activeSQLController;
}

function updateSQLProgressStatus() {
  const elapsed = sqlElapsedMs();
  document.body.dataset.sqlElapsedMs = String(Math.round(elapsed));
  const phase = document.body.dataset.sqlProgressPhase || "";
  const rows = Number(document.body.dataset.sqlProgressRows || 0);
  status.textContent = phase && rows > 0
    ? tf("sql.status.runningRows", {
        phase: sqlProgressPhaseLabel(phase),
        rows: formatCount(rows),
        seconds: formatElapsedSeconds(elapsed),
      })
    : tf("sql.status.runningElapsed", { seconds: formatElapsedSeconds(elapsed) });
}

function sqlElapsedMs() {
  return sqlProgressStartedAt ? Math.max(0, performance.now() - sqlProgressStartedAt) : 0;
}

function stopSQLProgressTimer() {
  if (sqlProgressTimer) {
    window.clearInterval(sqlProgressTimer);
    sqlProgressTimer = 0;
  }
  const elapsed = sqlElapsedMs();
  document.body.dataset.sqlElapsedMs = String(Math.round(elapsed));
  return elapsed;
}

function finishSQLProgress(controller) {
  if (activeSQLController !== controller) return;
  stopSQLProgressTimer();
  activeSQLController = null;
  runSqlButton.disabled = false;
  cancelSqlButton.hidden = true;
  cancelSqlButton.disabled = true;
  if (document.body.dataset.sqlProgress === "running") {
    document.body.dataset.sqlProgress = "idle";
  }
}

function cancelSQLRequest() {
  if (!activeSQLController) return;
  activeSQLController.abort();
  const elapsed = stopSQLProgressTimer();
  activeSQLController = null;
  runSqlButton.disabled = false;
  cancelSqlButton.hidden = true;
  cancelSqlButton.disabled = true;
  document.body.dataset.sqlProgress = "canceled";
  status.textContent = tf("sql.status.canceledElapsed", { seconds: formatElapsedSeconds(elapsed) });
}

function sqlProgressPhaseLabel(phase) {
  return translationOrEmpty(`sql.progress.${phase}`) || phase || t("sql.status.running");
}

function applySQLProgressEvent(event) {
  if (!event || event.type !== "progress") return;
  const phase = String(event.phase || "");
  const rows = Math.max(0, Number(event.rows || 0));
  sqlProgressEventCount++;
  document.body.dataset.sqlProgressEvents = String(sqlProgressEventCount);
  document.body.dataset.sqlProgressPhase = phase;
  document.body.dataset.sqlProgressRows = String(rows);
  document.body.dataset.sqlLoadedRows = String(rows);
  document.body.dataset.sqlProgressSource = String(event.source || "");
  document.body.dataset.sqlProgressDone = event.done ? `${phase}:${rows}` : "";
  updateSQLProgressStatus();
}

function applySQLProgressSummary(progress) {
  if (!progress) return;
  document.body.dataset.sqlLoadedRows = String(progress.loadedRows ?? 0);
  document.body.dataset.sqlProgressSources = String(progress.sources ?? 0);
  document.body.dataset.sqlProgressEvents = String(progress.events ?? sqlProgressEventCount);
}

async function readSQLResponse(response) {
  const contentType = response.headers.get("Content-Type") || "";
  if (!contentType.includes("application/x-ndjson") || !response.body) {
    const payload = await response.json();
    return payload;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let result = null;
  let errorPayload = null;
  const consumeLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const event = JSON.parse(trimmed);
    if (event.type === "progress") {
      applySQLProgressEvent(event);
    } else if (event.type === "result") {
      result = event.result;
    } else if (event.type === "error") {
      errorPayload = { error: event.error || "SQL failed", sqlError: event.sqlError };
    }
  };
  while (true) {
    const { value, done } = await reader.read();
    buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) consumeLine(line);
    if (done) break;
  }
  consumeLine(buffer);
  if (errorPayload) return errorPayload;
  if (!result) return { error: "SQL stream ended without a result" };
  return result;
}

async function runSQLQuery() {
  if (!ensureWholeDocumentAccess()) return;
  if (!documentId) return;
  const query = sqlInput.value.trim();
  if (!query) {
    status.textContent = t("sql.status.enterQuery");
    return;
  }
  lastSQLResult = null;
  clearSQLErrorState();
  clearSQLResultSelection();
  syncSQLResultActions();
  const controller = startSQLProgress();
  let payload = null;
  try {
    const response = await fetch("/api/sql", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({ documentId, query, limit: 500, streamProgress: true, progressInterval: 1000 }),
    });
    payload = await readSQLResponse(response);
    if (!response.ok || payload.error) {
      renderSQLError(payload);
      clearSQLResultSelection();
      syncSQLResultActions();
      return;
    }
  } catch (error) {
    if (error.name === "AbortError") {
      if (!activeSQLController || activeSQLController === controller) {
        const elapsed = stopSQLProgressTimer();
        document.body.dataset.sqlProgress = "canceled";
        status.textContent = tf("sql.status.canceledElapsed", { seconds: formatElapsedSeconds(elapsed) });
      }
      return;
    }
    renderSQLError({ error: error.message });
    clearSQLResultSelection();
    syncSQLResultActions();
    return;
  } finally {
    finishSQLProgress(controller);
  }
  clearSQLErrorState();
  lastSQLResult = payload;
  document.body.dataset.sqlStreamed = String(Boolean(payload.streamed));
  applySQLProgressSummary(payload.progress);
  renderSQLResult(payload);
  rememberSQLQuery(query);
  syncActiveSQLConsoleTabState();
  const elapsed = stopSQLProgressTimer();
  const statusKey = payload.progress?.loadedRows ? "sql.status.returnedTimedRows" : "sql.status.returnedTimed";
  status.textContent = tf(statusKey, {
    rows: formatCount(payload.rows.length),
    total: formatCount(payload.totalRows),
    loadedRows: formatCount(payload.progress?.loadedRows ?? 0),
    seconds: formatElapsedSeconds(elapsed),
  });
}

function sqlHistory() {
  try {
    const parsed = JSON.parse(localStorage.getItem(sqlHistoryStorageKey) || "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((query) => typeof query === "string" && query.trim())
      .slice(0, sqlHistoryLimit);
  } catch {
    return [];
  }
}

function rememberSQLQuery(query) {
  const normalized = query.trim();
  if (!normalized) return;
  const next = [
    normalized,
    ...sqlHistory().filter((item) => item !== normalized),
  ].slice(0, sqlHistoryLimit);
  try {
    localStorage.setItem(sqlHistoryStorageKey, JSON.stringify(next));
  } catch {
    status.textContent = t("sql.status.historySaveFailed");
  }
  renderSQLHistory();
}

function clearSQLHistory() {
  try {
    localStorage.removeItem(sqlHistoryStorageKey);
  } catch {
    status.textContent = t("sql.status.historyClearFailed");
  }
  renderSQLHistory();
}

function renderSQLHistory() {
  const history = sqlHistory();
  sqlHistoryList.replaceChildren();
  clearSqlHistoryButton.disabled = history.length === 0;
  if (history.length === 0) {
    const empty = document.createElement("span");
    empty.className = "sql-history-empty";
    empty.textContent = t("sql.empty.history");
    sqlHistoryList.append(empty);
    return;
  }
  for (const query of history) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "sql-history-item";
    button.title = query;
    button.textContent = compactSQLQuery(query);
    button.addEventListener("click", () => {
      sqlInput.value = query;
      sqlInput.focus();
      status.textContent = t("sql.status.historyLoaded");
    });
    sqlHistoryList.append(button);
  }
}

function compactSQLQuery(query) {
  return query.replace(/\s+/g, " ").trim();
}

function clearSQLErrorState() {
  delete document.body.dataset.sqlErrorMessage;
  delete document.body.dataset.sqlErrorLocation;
  delete document.body.dataset.sqlErrorToken;
  delete document.body.dataset.sqlErrorSnippet;
  delete document.body.dataset.sqlErrorCaret;
  delete document.body.dataset.sqlErrorPhase;
}

function renderSQLError(payload = {}) {
  const detail = payload.sqlError && typeof payload.sqlError === "object" ? payload.sqlError : {};
  const message = detail.message || payload.error || "Query failed";
  const line = Number(detail.line);
  const column = Number(detail.column);
  const hasLocation = Number.isInteger(line) && line > 0 && Number.isInteger(column) && column > 0;
  status.textContent = hasLocation
    ? tf("sql.status.failedAt", { line, column, message })
    : tf("sql.status.failed", { message });

  document.body.dataset.sqlErrorMessage = message;
  document.body.dataset.sqlErrorLocation = hasLocation ? `${line}:${column}` : "";
  document.body.dataset.sqlErrorToken = detail.token || "";
  document.body.dataset.sqlErrorSnippet = detail.snippet || "";
  document.body.dataset.sqlErrorCaret = detail.caret || "";
  document.body.dataset.sqlErrorPhase = detail.phase || "";

  const panel = document.createElement("div");
  panel.className = "sql-error";
  panel.setAttribute("role", "alert");

  const title = document.createElement("strong");
  title.textContent = t("sql.error.title");
  const messageNode = document.createElement("p");
  messageNode.textContent = message;
  panel.append(title, messageNode);

  if (hasLocation || detail.phase || detail.token) {
    const meta = document.createElement("span");
    meta.className = "sql-error-meta";
    meta.textContent = [
      hasLocation ? tf("sql.error.location", { line, column }) : "",
      detail.token ? tf("sql.error.token", { token: detail.token }) : "",
      detail.phase ? tf("sql.error.phase", { phase: detail.phase }) : "",
    ].filter(Boolean).join(" · ");
    panel.append(meta);
  }

  if (detail.snippet) {
    const snippet = document.createElement("pre");
    snippet.className = "sql-error-snippet";
    snippet.textContent = detail.caret ? `${detail.snippet}\n${detail.caret}` : detail.snippet;
    panel.append(snippet);
  }

  sqlResult.replaceChildren(panel);
}

async function openProfilePanel() {
  if (!documentId || profileTabButton.disabled) return;
  setViewMode("profile");
  await loadProfile();
}

function parseProfileSchemaText(text) {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const parsed = JSON.parse(trimmed);
  return normalizeProfileSchemaObject(parsed);
}

function activeProfileSchema() {
  return parseProfileSchemaText(profileSchemaText);
}

function normalizeProfileSchemaObject(value) {
  if (!value || typeof value !== "object") {
    throw new Error("Schema must be an object.");
  }
  const source = profileSchemaSourceObject(value);
  const columns = profileSchemaSourceColumns(source);
  if (!columns.length) {
    throw new Error("Schema must include columns or fields.");
  }
  const requiredNames = schemaNameSet(source.required);
  const primaryKeyNames = schemaNameSet(source.primaryKey ?? source.primaryKeys);
  const normalized = columns
    .map((column) => normalizeProfileSchemaColumn(column, requiredNames, primaryKeyNames))
    .filter(Boolean);
  if (!normalized.length) {
    throw new Error("Schema has no valid columns.");
  }
  return { columns: normalized };
}

function profileSchemaSourceObject(value) {
  if (Array.isArray(value.fields) || Array.isArray(value.columns) || isPlainSchemaObject(value.properties)) return value;
  if (value.schema && typeof value.schema === "object") return profileSchemaSourceObject(value.schema);
  if (value.tableSchema && typeof value.tableSchema === "object") return profileSchemaSourceObject(value.tableSchema);
  for (const collectionKey of ["tables", "resources"]) {
    if (!Array.isArray(value[collectionKey])) continue;
    for (const table of value[collectionKey]) {
      if (table?.schema || table?.tableSchema) return profileSchemaSourceObject(table.schema || table.tableSchema);
    }
  }
  return value;
}

function profileSchemaSourceColumns(source) {
  if (Array.isArray(source.columns)) return source.columns;
  if (Array.isArray(source.fields)) return source.fields;
  if (isPlainSchemaObject(source.properties)) {
    return Object.entries(source.properties)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([name, property]) => {
        if (!isPlainSchemaObject(property)) return null;
        const column = { ...property };
        if (!schemaString(column.name ?? column.title ?? column.label)) column.name = name;
        return column;
      })
      .filter(Boolean);
  }
  return [];
}

function isPlainSchemaObject(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function schemaNameSet(value) {
  if (typeof value === "string") return new Set([value]);
  if (!Array.isArray(value)) return new Set();
  return new Set(value.filter((item) => typeof item === "string" && item.trim()).map((item) => item.trim()));
}

function normalizeProfileSchemaColumn(column, requiredNames, primaryKeyNames) {
  if (!column || typeof column !== "object") return null;
  const constraints = column.constraints && typeof column.constraints === "object" ? column.constraints : {};
  const datatype = column.datatype ?? column.dataType ?? column.type;
  const datatypeObject = datatype && typeof datatype === "object" ? datatype : {};
  const name = String(column.name ?? column.title ?? column.label ?? "").trim();
  const columnNumber = schemaPositiveInteger(column.column ?? column.index ?? column.number);
  const rule = {};
  if (name) rule.name = name;
  if (columnNumber) rule.column = columnNumber;
  const type = normalizeProfileSchemaType(datatypeObject.base ?? datatypeObject.type ?? datatype ?? constraints.type);
  if (type) rule.type = type;
  const formatType =
    normalizeProfileSchemaFormat(column.format) ||
    normalizeProfileSchemaFormat(datatypeObject.format) ||
    normalizeProfileSchemaFormat(constraints.format);
  if (formatType && (!rule.type || rule.type === "string")) rule.type = formatType;
  if (Boolean(column.required ?? constraints.required) || requiredNames.has(name) || primaryKeyNames.has(name)) rule.required = true;
  if (Boolean(column.unique ?? constraints.unique) || primaryKeyNames.has(name)) rule.unique = true;
  const enumValues = schemaAllowedValues(column, constraints);
  if (enumValues.length) rule.enum = enumValues;
  const pattern = String(column.pattern ?? constraints.pattern ?? constraints.regex ?? "").trim();
  if (pattern) rule.pattern = pattern;
  const rangeSources = [column, constraints, datatypeObject];
  const exclusiveMin = schemaNumberFromSources(rangeSources, ["exclusiveMinimum", "exclusive_minimum", "exclusiveMin"]);
  const exclusiveMax = schemaNumberFromSources(rangeSources, ["exclusiveMaximum", "exclusive_maximum", "exclusiveMax"]);
  const min = exclusiveMin ?? schemaNumberFromSources(rangeSources, ["min", "minimum"]);
  const max = exclusiveMax ?? schemaNumberFromSources(rangeSources, ["max", "maximum"]);
  if (min != null) rule.min = min;
  if (max != null) rule.max = max;
  if (exclusiveMin != null || (min != null && schemaBoolFromSources(rangeSources, ["exclusiveMinimum", "exclusive_minimum", "exclusiveMin"]))) {
    rule.exclusiveMinimum = true;
  }
  if (exclusiveMax != null || (max != null && schemaBoolFromSources(rangeSources, ["exclusiveMaximum", "exclusive_maximum", "exclusiveMax"]))) {
    rule.exclusiveMaximum = true;
  }
  const minLength = schemaNonNegativeInteger(
    column.minLength ??
      column.minimumLength ??
      column.min_length ??
      column.minimum_length ??
      constraints.minLength ??
      constraints.minimumLength ??
      constraints.min_length ??
      constraints.minimum_length ??
      datatypeObject.minLength ??
      datatypeObject.minimumLength ??
      datatypeObject.min_length ??
      datatypeObject.minimum_length,
  );
  const maxLength = schemaNonNegativeInteger(
    column.maxLength ??
      column.maximumLength ??
      column.max_length ??
      column.maximum_length ??
      constraints.maxLength ??
      constraints.maximumLength ??
      constraints.max_length ??
      constraints.maximum_length ??
      datatypeObject.maxLength ??
      datatypeObject.maximumLength ??
      datatypeObject.max_length ??
      datatypeObject.maximum_length,
  );
  if (minLength != null) rule.minLength = minLength;
  if (maxLength != null) rule.maxLength = maxLength;
  const defaultValue = schemaString(column.default ?? column.defaultValue ?? column.default_value ?? constraints.default ?? constraints.defaultValue ?? constraints.default_value);
  if (defaultValue !== "") rule.default = defaultValue;
  return ruleHasValidation(rule) ? rule : null;
}

function schemaPositiveInteger(value) {
  const number = Number.parseInt(value, 10);
  return Number.isInteger(number) && number > 0 ? number : 0;
}

function schemaNumber(value) {
  if (value == null || value === "") return null;
  if (typeof value === "boolean") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function schemaNumberFromSources(sources, keys) {
  for (const source of sources) {
    if (!source || typeof source !== "object") continue;
    for (const key of keys) {
      const number = schemaNumber(source[key]);
      if (number != null) return number;
    }
  }
  return null;
}

function schemaBoolFromSources(sources, keys) {
  for (const source of sources) {
    if (!source || typeof source !== "object") continue;
    for (const key of keys) {
      if (schemaBool(source[key])) return true;
    }
  }
  return false;
}

function schemaBool(value) {
  if (value === true) return true;
  const text = schemaString(value).toLowerCase();
  return text === "true" || text === "1" || text === "yes";
}

function schemaNonNegativeInteger(value) {
  if (value == null || value === "") return null;
  const number = Number(value);
  return Number.isInteger(number) && number >= 0 ? number : null;
}

function schemaArrayValues(value) {
  if (Array.isArray(value)) {
    return value.map(schemaAllowedValue).filter(Boolean);
  }
  if (typeof value === "string") {
    return value.split(",").map((item) => item.trim()).filter(Boolean);
  }
  return [];
}

function schemaAllowedValues(column, constraints) {
  for (const source of [column, constraints]) {
    const value = schemaAllowedValue(source?.const ?? source?.constant);
    if (value) return [value];
  }
  return schemaArrayValues(column.enum ?? constraints.enum ?? constraints.oneOf ?? constraints.values ?? constraints.in);
}

function schemaAllowedValue(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return schemaString(value.const ?? value.constant);
  }
  return schemaString(value);
}

function schemaString(value) {
  if (value == null) return "";
  return String(value).trim();
}

function normalizeProfileSchemaType(value) {
  if (Array.isArray(value)) {
    for (const item of value) {
      const type = normalizeProfileSchemaType(item);
      if (type) return type;
    }
    return "";
  }
  const type = normalizeProfileSchemaTypeName(value);
  if (!type || type === "null") return "";
  if (["integer", "int", "long", "short", "byte", "nonnegativeinteger", "nonpositiveinteger", "positiveinteger", "negativeinteger", "unsignedlong", "unsignedint", "unsignedshort", "unsignedbyte"].includes(type)) return "integer";
  if (["number", "numeric", "float", "double"].includes(type)) return "number";
  if (["decimal"].includes(type)) return "decimal";
  if (["boolean", "bool"].includes(type)) return "boolean";
  if (["date"].includes(type)) return "date";
  if (["datetime", "date-time", "timestamp"].includes(type)) return "datetime";
  if (["time"].includes(type)) return "time";
  if (["year", "gyear"].includes(type)) return "year";
  if (["yearmonth", "year-month", "gyearmonth"].includes(type)) return "yearmonth";
  if (["string", "text", "normalizedstring", "token", "uri", "url", "anyuri", "email"].includes(type)) return "string";
  return type;
}

function syncProfileSchemaControls() {
  if (!profileSchemaInput) return;
  if (profileSchemaInput.value !== profileSchemaText) profileSchemaInput.value = profileSchemaText;
  profileSchemaInput.placeholder = defaultProfileSchemaText;
  profileSchemaInput.hidden = !profileSchemaVisible;
  toggleProfileSchemaButton.setAttribute("aria-expanded", profileSchemaVisible ? "true" : "false");
  const text = profileSchemaText.trim();
  resetProfileSchemaButton.disabled = !text && !localStorage.getItem(profileSchemaStorageKey);
  saveProfileSchemaButton.disabled = !text;
  if (!text) {
    profileSchemaStatus.textContent = t("profile.noSchema");
    document.body.dataset.profileSchemaRules = "0";
    renderProfileRuleList([]);
    syncSavedProfileSchemaControls();
    return;
  }
  try {
    const schema = parseProfileSchemaText(text);
    const rules = schema.columns.length;
    profileSchemaStatus.textContent = tf("profile.schemaRules", { count: formatCount(rules) });
    document.body.dataset.profileSchemaRules = String(rules);
    renderProfileRuleList(schema.columns);
  } catch (error) {
    profileSchemaStatus.textContent = t("profile.invalidSchema");
    document.body.dataset.profileSchemaRules = "invalid";
    renderProfileRuleList([]);
  }
  syncSavedProfileSchemaControls();
}

function toggleProfileSchemaEditor() {
  profileSchemaVisible = !profileSchemaVisible;
  syncProfileSchemaControls();
}

function updateProfileSchemaDraft() {
  profileSchemaText = profileSchemaInput.value;
  profileData = null;
  syncProfileSchemaControls();
}

function saveProfileSchema() {
  let schema;
  try {
    schema = parseProfileSchemaText(profileSchemaText);
  } catch (error) {
    status.textContent = tf("profile.schema.statusInvalid", { message: error.message });
    syncProfileSchemaControls();
    return;
  }
  profileSchemaText = JSON.stringify(schema, null, 2);
  localStorage.setItem(profileSchemaStorageKey, profileSchemaText);
  const name = profileSchemaNameInput.value.trim();
  let message = t("profile.schema.saved");
  if (name) {
    const saved = saveNamedProfileSchema(name, profileSchemaText);
    message = tf("profile.schema.savedAs", { name: saved.name });
  }
  profileData = null;
  syncProfileSchemaControls();
  status.textContent = message;
  void loadProfile(true);
}

function resetProfileSchema() {
  localStorage.removeItem(profileSchemaStorageKey);
  profileSchemaText = "";
  profileData = null;
  syncProfileSchemaControls();
  status.textContent = t("profile.schema.reset");
  void loadProfile(true);
}

function loadSavedProfileSchemas() {
  try {
    const parsed = JSON.parse(localStorage.getItem(profileSchemasStorageKey) || "[]");
    const rawSchemas = Array.isArray(parsed) ? parsed : parsed?.schemas;
    if (!Array.isArray(rawSchemas)) return [];
    return uniqueSavedProfileSchemas(rawSchemas.map(normalizeSavedProfileSchema).filter(Boolean));
  } catch {
    return [];
  }
}

function normalizeSavedProfileSchema(item) {
  if (!item || typeof item !== "object") return null;
  const schemaText = typeof item.schemaText === "string"
    ? item.schemaText
    : (item.schema ? JSON.stringify(item.schema, null, 2) : "");
  if (!schemaText.trim()) return null;
  let schema;
  try {
    schema = parseProfileSchemaText(schemaText);
  } catch {
    return null;
  }
  const name = normalizeProfileSchemaName(item.name || item.title || "Validation Schema");
  return {
    id: typeof item.id === "string" && item.id ? item.id : profileSchemaID(name),
    name,
    schemaText: JSON.stringify(schema, null, 2),
    updatedAt: typeof item.updatedAt === "string" && item.updatedAt ? item.updatedAt : new Date().toISOString(),
  };
}

function normalizeProfileSchemaName(name) {
  return String(name || "").replace(/\s+/g, " ").trim().slice(0, 80) || "Validation Schema";
}

function profileSchemaID(name) {
  const slug = normalizeProfileSchemaName(name)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32) || "schema";
  return `${slug}-${Date.now().toString(36)}`;
}

function uniqueSavedProfileSchemas(schemas) {
  const unique = [];
  const seen = new Set();
  for (const schema of schemas) {
    const key = schema.name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(schema);
  }
  return unique.slice(0, profileSchemasLimit);
}

function persistSavedProfileSchemas() {
  const payload = {
    kind: profileSchemasExportKind,
    version: 1,
    schemas: savedProfileSchemasState,
  };
  localStorage.setItem(profileSchemasStorageKey, JSON.stringify(payload));
  document.body.dataset.profileSavedSchemaCount = String(savedProfileSchemasState.length);
}

function saveNamedProfileSchema(name, schemaText) {
  const schema = parseProfileSchemaText(schemaText);
  const normalizedName = normalizeProfileSchemaName(name);
  const existing = savedProfileSchemasState.find((item) => item.name.toLowerCase() === normalizedName.toLowerCase());
  const saved = {
    id: existing?.id || profileSchemaID(normalizedName),
    name: normalizedName,
    schemaText: JSON.stringify(schema, null, 2),
    updatedAt: new Date().toISOString(),
  };
  savedProfileSchemasState = uniqueSavedProfileSchemas([
    saved,
    ...savedProfileSchemasState.filter((item) => item.id !== saved.id && item.name.toLowerCase() !== normalizedName.toLowerCase()),
  ]);
  persistSavedProfileSchemas();
  savedProfileSchemaSelect.value = saved.id;
  document.body.dataset.profileSchemaSaved = saved.name;
  syncSavedProfileSchemaControls(saved.id);
  return saved;
}

function syncSavedProfileSchemaControls(preferredID = "") {
  if (!savedProfileSchemaSelect) return;
  const selectedID = preferredID || savedProfileSchemaSelect.value;
  savedProfileSchemaSelect.replaceChildren(profileSchemaOption("", t("profile.savedSchemas")));
  for (const schema of savedProfileSchemasState) {
    savedProfileSchemaSelect.append(profileSchemaOption(schema.id, schema.name));
  }
  if (savedProfileSchemasState.some((schema) => schema.id === selectedID)) {
    savedProfileSchemaSelect.value = selectedID;
  }
  const hasSelection = savedProfileSchemasState.some((schema) => schema.id === savedProfileSchemaSelect.value);
  applyProfileSchemaButton.disabled = !hasSelection;
  deleteProfileSchemaButton.disabled = !hasSelection;
  exportProfileSchemasButton.disabled = savedProfileSchemasState.length === 0;
  applyProfileSchemaImportButton.disabled = profileSchemaImportText.value.trim() === "";
  document.body.dataset.profileSavedSchemaCount = String(savedProfileSchemasState.length);
}

function profileSchemaOption(value, label) {
  const option = document.createElement("option");
  option.value = value;
  option.textContent = label;
  return option;
}

function applySavedProfileSchema() {
  const schema = savedProfileSchemasState.find((item) => item.id === savedProfileSchemaSelect.value);
  if (!schema) {
    status.textContent = t("profile.schema.notFound");
    syncSavedProfileSchemaControls();
    return;
  }
  profileSchemaText = schema.schemaText;
  profileSchemaVisible = true;
  profileSchemaNameInput.value = schema.name;
  localStorage.setItem(profileSchemaStorageKey, profileSchemaText);
  profileData = null;
  document.body.dataset.profileSchemaApplied = schema.name;
  syncProfileSchemaControls();
  status.textContent = tf("profile.schema.applied", { name: schema.name });
  void loadProfile(true);
}

function deleteSavedProfileSchema() {
  const selectedID = savedProfileSchemaSelect.value;
  const before = savedProfileSchemasState.length;
  savedProfileSchemasState = savedProfileSchemasState.filter((schema) => schema.id !== selectedID);
  persistSavedProfileSchemas();
  savedProfileSchemaSelect.value = "";
  syncSavedProfileSchemaControls();
  status.textContent = before === savedProfileSchemasState.length
    ? t("profile.schema.notFound")
    : t("profile.schema.deleted");
}

function exportProfileSchemas() {
  const payload = {
    kind: profileSchemasExportKind,
    version: 1,
    exportedAt: new Date().toISOString(),
    schemas: savedProfileSchemasState,
  };
  const text = `${JSON.stringify(payload, null, 2)}\n`;
  window.__opencsvLastProfileSchemaExportText = text;
  document.body.dataset.profileSchemaExport = String(savedProfileSchemasState.length);
  document.body.dataset.profileSchemaExportPreview = text.slice(0, 500);
  triggerDownload(text, "opencsv-profile-schemas.json", "application/json;charset=utf-8");
  status.textContent = tf("profile.schema.exported", { count: formatCount(savedProfileSchemasState.length) });
}

function showProfileSchemaImportPanel() {
  profileSchemaImportPanel.hidden = false;
  profileSchemaImportText.value = "";
  document.body.dataset.profileSchemaImportPanel = "open";
  syncSavedProfileSchemaControls();
  profileSchemaImportText.focus();
}

function cancelProfileSchemaImport() {
  profileSchemaImportPanel.hidden = true;
  profileSchemaImportText.value = "";
  document.body.dataset.profileSchemaImportPanel = "closed";
  syncSavedProfileSchemaControls();
}

function applyProfileSchemaImport() {
  try {
    const imported = parseProfileSchemaImport(profileSchemaImportText.value);
    savedProfileSchemasState = uniqueSavedProfileSchemas([...imported, ...savedProfileSchemasState]);
    persistSavedProfileSchemas();
    profileSchemaImportPanel.hidden = true;
    profileSchemaImportText.value = "";
    document.body.dataset.profileSchemaImport = String(imported.length);
    document.body.dataset.profileSchemaImportPanel = "closed";
    syncSavedProfileSchemaControls();
    status.textContent = tf("profile.schema.imported", { count: formatCount(imported.length) });
  } catch (error) {
    status.textContent = tf("profile.schema.importFailed", { message: error.message });
    document.body.dataset.profileSchemaImport = "error";
  }
}

function parseProfileSchemaImport(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("invalid JSON");
  }
  const rawSchemas = Array.isArray(parsed) ? parsed : parsed?.schemas;
  let directSchema = [];
  if (!Array.isArray(rawSchemas)) {
    try {
      directSchema = [{ name: parsed.name || parsed.title || "Imported Schema", schema: normalizeProfileSchemaObject(parsed) }];
    } catch {
      directSchema = [];
    }
  }
  const schemas = Array.isArray(rawSchemas) ? rawSchemas : directSchema;
  if (!Array.isArray(schemas)) throw new Error("missing schemas array");
  const normalized = schemas.map(normalizeSavedProfileSchema).filter(Boolean);
  if (normalized.length === 0) throw new Error("no valid schemas");
  return normalized;
}

function schemaDraftFromText() {
  try {
    return parseProfileSchemaText(profileSchemaText) || { columns: [] };
  } catch {
    return { columns: [] };
  }
}

function profileRuleCount() {
  const schema = schemaDraftFromText();
  return Array.isArray(schema.columns) ? schema.columns.length : 0;
}

function normalizeProfileRuleIndex(index, rules = null) {
  const count = Array.isArray(rules) ? rules.length : profileRuleCount();
  const ruleIndex = Number.parseInt(index, 10);
  if (!Number.isInteger(ruleIndex) || ruleIndex < 0 || ruleIndex >= count) {
    return count > 0 ? 0 : -1;
  }
  return ruleIndex;
}

function effectiveProfileRuleIndex() {
  return normalizeProfileRuleIndex(activeProfileRuleIndex);
}

function setActiveProfileRuleIndex(index, rules = null) {
  activeProfileRuleIndex = normalizeProfileRuleIndex(index, rules);
  document.body.dataset.profileRuleActive = activeProfileRuleIndex >= 0 ? String(activeProfileRuleIndex) : "";
  return activeProfileRuleIndex;
}

function profileRuleCanMove(delta) {
  const schema = schemaDraftFromText();
  const rules = Array.isArray(schema.columns) ? schema.columns : [];
  const index = normalizeProfileRuleIndex(activeProfileRuleIndex, rules);
  const targetIndex = index + delta;
  return index >= 0 && targetIndex >= 0 && targetIndex < rules.length;
}

function profileRuleFromBuilder() {
  const rule = {};
  const name = profileRuleNameInput.value.trim();
  const column = Number.parseInt(profileRuleColumnInput.value, 10);
  if (name) rule.name = name;
  if (Number.isInteger(column) && column > 0) rule.column = column;
  if (profileRuleRequiredToggle.checked) rule.required = true;
  if (profileRuleUniqueToggle.checked) rule.unique = true;
  if (profileRuleTypeSelect.value) rule.type = profileRuleTypeSelect.value;
  const enumValues = profileRuleEnumInput.value
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (enumValues.length) rule.enum = enumValues;
  const pattern = profileRulePatternInput.value.trim();
  if (pattern) rule.pattern = pattern;
  const defaultValue = profileRuleDefaultInput.value.trim();
  if (defaultValue) rule.default = defaultValue;
  const minValue = Number.parseFloat(profileRuleMinInput.value);
  const maxValue = Number.parseFloat(profileRuleMaxInput.value);
  const minLengthValue = Number.parseInt(profileRuleMinLengthInput.value, 10);
  const maxLengthValue = Number.parseInt(profileRuleMaxLengthInput.value, 10);
  if (profileRuleMinInput.value.trim() !== "" && Number.isFinite(minValue)) {
    rule.min = minValue;
    if (profileRuleExclusiveMinToggle.checked) rule.exclusiveMinimum = true;
  }
  if (profileRuleMaxInput.value.trim() !== "" && Number.isFinite(maxValue)) {
    rule.max = maxValue;
    if (profileRuleExclusiveMaxToggle.checked) rule.exclusiveMaximum = true;
  }
  if (profileRuleMinLengthInput.value.trim() !== "" && Number.isInteger(minLengthValue) && minLengthValue >= 0) {
    rule.minLength = minLengthValue;
  }
  if (profileRuleMaxLengthInput.value.trim() !== "" && Number.isInteger(maxLengthValue) && maxLengthValue >= 0) {
    rule.maxLength = maxLengthValue;
  }
  if (!rule.name && !rule.column) {
    throw new Error(t("profile.rule.chooseColumn"));
  }
  return rule;
}

function normalizeProfileSchemaFormat(value) {
  const format = normalizeProfileSchemaTypeName(value);
  if (["date-time", "datetime", "timestamp"].includes(format)) return "datetime";
  if (["date", "full-date"].includes(format)) return "date";
  if (["time", "full-time"].includes(format)) return "time";
  return "";
}

function normalizeProfileSchemaTypeName(value) {
  let type = String(value ?? "").toLowerCase().trim();
  if (!type) return "";
  const fragmentIndex = type.lastIndexOf("#");
  const slashIndex = type.lastIndexOf("/");
  if (fragmentIndex >= 0) {
    type = type.slice(fragmentIndex + 1);
  } else if (slashIndex >= 0) {
    type = type.slice(slashIndex + 1);
  }
  return type.replace(/^xsd:/, "").replace(/^xmlschema:/, "");
}

function ruleHasValidation(rule) {
  return Boolean(
    rule.name ||
      rule.column ||
      rule.required ||
      rule.unique ||
      rule.type ||
      rule.pattern ||
      rule.default ||
      rule.min != null ||
      rule.max != null ||
      rule.minLength != null ||
      rule.maxLength != null ||
      (Array.isArray(rule.enum) && rule.enum.length),
  );
}

function saveProfileRuleFromBuilder() {
  let rule;
  try {
    rule = profileRuleFromBuilder();
  } catch (error) {
    status.textContent = tf("profile.rule.invalid", { message: error.message });
    return;
  }
  const schema = schemaDraftFromText();
  const rules = Array.isArray(schema.columns) ? [...schema.columns] : [];
  const updating = editingProfileRuleIndex >= 0 && editingProfileRuleIndex < rules.length;
  const targetIndex = updating ? editingProfileRuleIndex : rules.length;
  if (editingProfileRuleIndex >= 0 && editingProfileRuleIndex < rules.length) {
    rules[editingProfileRuleIndex] = rule;
  } else {
    rules.push(rule);
  }
  schema.columns = rules.filter(ruleHasValidation);
  profileSchemaText = JSON.stringify(schema, null, 2);
  localStorage.setItem(profileSchemaStorageKey, profileSchemaText);
  profileData = null;
  setActiveProfileRuleIndex(targetIndex, schema.columns);
  const message = updating ? t("profile.rule.updated") : t("profile.rule.added");
  clearProfileRuleBuilder(false);
  document.body.dataset.profileRuleBuilder = `${updating ? "update" : "add"}:${schema.columns.length}`;
  syncProfileSchemaControls();
  status.textContent = message;
  void loadProfile(true);
}

function clearProfileRuleBuilder(resetStatus = true) {
  editingProfileRuleIndex = -1;
  profileRuleNameInput.value = "";
  profileRuleColumnInput.value = "";
  profileRuleTypeSelect.value = "";
  profileRuleRequiredToggle.checked = false;
  profileRuleUniqueToggle.checked = false;
  profileRuleEnumInput.value = "";
  profileRulePatternInput.value = "";
  profileRuleDefaultInput.value = "";
  profileRuleMinInput.value = "";
  profileRuleMaxInput.value = "";
  profileRuleExclusiveMinToggle.checked = false;
  profileRuleExclusiveMaxToggle.checked = false;
  profileRuleMinLengthInput.value = "";
  profileRuleMaxLengthInput.value = "";
  saveProfileRuleButton.textContent = t("profile.rule.save");
  document.body.dataset.profileRuleBuilder = "clear";
  if (resetStatus) status.textContent = t("profile.rule.cleared");
}

function editProfileRule(index) {
  const schema = schemaDraftFromText();
  const rules = Array.isArray(schema.columns) ? schema.columns : [];
  const targetIndex = normalizeProfileRuleIndex(index, rules);
  const rule = rules[targetIndex];
  if (!rule) {
    status.textContent = t("profile.rule.notFound");
    return;
  }
  setActiveProfileRuleIndex(targetIndex, rules);
  editingProfileRuleIndex = targetIndex;
  profileRuleNameInput.value = rule.name || "";
  profileRuleColumnInput.value = rule.column || "";
  profileRuleTypeSelect.value = rule.type || "";
  profileRuleRequiredToggle.checked = Boolean(rule.required);
  profileRuleUniqueToggle.checked = Boolean(rule.unique);
  profileRuleEnumInput.value = Array.isArray(rule.enum) ? rule.enum.join(", ") : "";
  profileRulePatternInput.value = rule.pattern || "";
  profileRuleDefaultInput.value = rule.default || "";
  profileRuleMinInput.value = rule.min ?? "";
  profileRuleMaxInput.value = rule.max ?? "";
  profileRuleExclusiveMinToggle.checked = Boolean(rule.exclusiveMinimum);
  profileRuleExclusiveMaxToggle.checked = Boolean(rule.exclusiveMaximum);
  profileRuleMinLengthInput.value = rule.minLength ?? "";
  profileRuleMaxLengthInput.value = rule.maxLength ?? "";
  saveProfileRuleButton.textContent = t("profile.rule.update");
  document.body.dataset.profileRuleBuilder = `edit:${targetIndex}`;
  status.textContent = tf("profile.rule.editing", { index: targetIndex + 1 });
}

function removeProfileRule(index) {
  const schema = schemaDraftFromText();
  const rules = Array.isArray(schema.columns) ? [...schema.columns] : [];
  const targetIndex = normalizeProfileRuleIndex(index, rules);
  if (targetIndex < 0 || targetIndex >= rules.length) {
    status.textContent = t("profile.rule.notFound");
    return;
  }
  rules.splice(targetIndex, 1);
  schema.columns = rules;
  profileSchemaText = JSON.stringify(schema, null, 2);
  localStorage.setItem(profileSchemaStorageKey, profileSchemaText);
  profileData = null;
  setActiveProfileRuleIndex(Math.min(targetIndex, rules.length - 1), rules);
  clearProfileRuleBuilder(false);
  document.body.dataset.profileRuleBuilder = `remove:${targetIndex}:${rules.length}`;
  syncProfileSchemaControls();
  status.textContent = t("profile.rule.removed");
  void loadProfile(true);
}

function duplicateProfileRule(index) {
  const schema = schemaDraftFromText();
  const rules = Array.isArray(schema.columns) ? [...schema.columns] : [];
  const targetIndex = normalizeProfileRuleIndex(index, rules);
  const rule = rules[targetIndex];
  if (!rule) {
    status.textContent = t("profile.rule.notFound");
    return;
  }
  const duplicate = JSON.parse(JSON.stringify(rule));
  rules.splice(targetIndex + 1, 0, duplicate);
  schema.columns = rules;
  profileSchemaText = JSON.stringify(schema, null, 2);
  localStorage.setItem(profileSchemaStorageKey, profileSchemaText);
  profileData = null;
  setActiveProfileRuleIndex(targetIndex + 1, rules);
  clearProfileRuleBuilder(false);
  document.body.dataset.profileRuleBuilder = `duplicate:${targetIndex}->${targetIndex + 1}:${rules.length}`;
  syncProfileSchemaControls();
  status.textContent = tf("profile.rule.duplicated", { index: targetIndex + 2 });
  void loadProfile(true);
}

function moveProfileRule(index, delta) {
  const schema = schemaDraftFromText();
  const rules = Array.isArray(schema.columns) ? [...schema.columns] : [];
  const targetIndex = normalizeProfileRuleIndex(index, rules);
  const nextIndex = targetIndex + delta;
  if (targetIndex < 0 || nextIndex < 0 || nextIndex >= rules.length) {
    status.textContent = t("profile.rule.notFound");
    return;
  }
  const movedRule = rules[targetIndex];
  rules[targetIndex] = rules[nextIndex];
  rules[nextIndex] = movedRule;
  if (editingProfileRuleIndex === targetIndex) {
    editingProfileRuleIndex = nextIndex;
  } else if (editingProfileRuleIndex === nextIndex) {
    editingProfileRuleIndex = targetIndex;
  }
  schema.columns = rules;
  profileSchemaText = JSON.stringify(schema, null, 2);
  localStorage.setItem(profileSchemaStorageKey, profileSchemaText);
  profileData = null;
  setActiveProfileRuleIndex(nextIndex, rules);
  document.body.dataset.profileRuleBuilder = `move:${targetIndex}->${nextIndex}:${rules.length}`;
  syncProfileSchemaControls();
  status.textContent = tf("profile.rule.moved", { index: nextIndex + 1 });
  void loadProfile(true);
}

function renderProfileRuleList(rules) {
  if (!profileRuleList) return;
  const safeRules = Array.isArray(rules) ? rules : [];
  setActiveProfileRuleIndex(activeProfileRuleIndex, safeRules);
  profileRuleList.setAttribute("role", "listbox");
  profileRuleList.replaceChildren();
  if (!safeRules.length) {
    const empty = document.createElement("div");
    empty.className = "profile-rule-empty";
    empty.textContent = t("profile.rule.none");
    profileRuleList.append(empty);
    document.body.dataset.profileRuleListCount = "0";
    return;
  }
  for (const [index, rule] of safeRules.entries()) {
    const item = document.createElement("div");
    item.className = "profile-rule-item";
    item.dataset.ruleIndex = String(index);
    item.tabIndex = 0;
    item.setAttribute("role", "option");
    item.setAttribute("aria-selected", index === activeProfileRuleIndex ? "true" : "false");
    const selectRule = () => {
      setActiveProfileRuleIndex(index, safeRules);
      renderProfileRuleList(safeRules);
    };
    item.addEventListener("click", (event) => {
      if (event.target.closest("button")) return;
      selectRule();
    });
    item.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      selectRule();
    });
    const label = document.createElement("strong");
    label.textContent = profileRuleTitle(rule, index);
    const detail = document.createElement("span");
    detail.textContent = profileRuleSummary(rule);
    const actions = document.createElement("div");
    actions.className = "profile-rule-item-actions";
    const editButton = document.createElement("button");
    editButton.type = "button";
    editButton.dataset.command = "profile.editRule";
    editButton.textContent = t("profile.rule.edit");
    editButton.addEventListener("click", () => {
      setActiveProfileRuleIndex(index, safeRules);
      void executeCommand("profile.editRule");
    });
    const duplicateButton = document.createElement("button");
    duplicateButton.type = "button";
    duplicateButton.dataset.command = "profile.duplicateRule";
    duplicateButton.textContent = t("profile.rule.duplicate");
    duplicateButton.addEventListener("click", () => {
      setActiveProfileRuleIndex(index, safeRules);
      void executeCommand("profile.duplicateRule");
    });
    const moveUpButton = document.createElement("button");
    moveUpButton.type = "button";
    moveUpButton.dataset.command = "profile.moveRuleUp";
    moveUpButton.disabled = index === 0;
    moveUpButton.textContent = t("profile.rule.moveUp");
    moveUpButton.addEventListener("click", () => {
      setActiveProfileRuleIndex(index, safeRules);
      void executeCommand("profile.moveRuleUp");
    });
    const moveDownButton = document.createElement("button");
    moveDownButton.type = "button";
    moveDownButton.dataset.command = "profile.moveRuleDown";
    moveDownButton.disabled = index === safeRules.length - 1;
    moveDownButton.textContent = t("profile.rule.moveDown");
    moveDownButton.addEventListener("click", () => {
      setActiveProfileRuleIndex(index, safeRules);
      void executeCommand("profile.moveRuleDown");
    });
    const removeButton = document.createElement("button");
    removeButton.type = "button";
    removeButton.dataset.command = "profile.removeRule";
    removeButton.textContent = t("profile.rule.remove");
    removeButton.addEventListener("click", () => {
      setActiveProfileRuleIndex(index, safeRules);
      void executeCommand("profile.removeRule");
    });
    actions.append(editButton, duplicateButton, moveUpButton, moveDownButton, removeButton);
    item.append(label, detail, actions);
    profileRuleList.append(item);
  }
  document.body.dataset.profileRuleListCount = String(safeRules.length);
}

function profileRuleTitle(rule, index) {
  if (rule.name) return rule.name;
  if (rule.column) return `${t("profile.columns.column")} ${rule.column}`;
  return tf("profile.rule.rule", { index: index + 1 });
}

function profileRuleSummary(rule) {
  const parts = [];
  if (rule.required) parts.push(t("profile.rule.requiredSummary"));
  if (rule.unique) parts.push(t("profile.rule.uniqueSummary"));
  if (rule.type) parts.push(tf("profile.rule.typeSummary", { type: profileTypeLabel(rule.type) }));
  if (Array.isArray(rule.enum) && rule.enum.length) parts.push(tf("profile.rule.enumSummary", { values: rule.enum.join("|") }));
  if (rule.pattern) parts.push(tf("profile.rule.patternSummary", { pattern: rule.pattern }));
  if (rule.min != null) {
    parts.push(tf(rule.exclusiveMinimum ? "profile.rule.exclusiveMinSummary" : "profile.rule.minSummary", { value: rule.min }));
  }
  if (rule.max != null) {
    parts.push(tf(rule.exclusiveMaximum ? "profile.rule.exclusiveMaxSummary" : "profile.rule.maxSummary", { value: rule.max }));
  }
  if (rule.minLength != null) parts.push(tf("profile.rule.minLengthSummary", { value: rule.minLength }));
  if (rule.maxLength != null) parts.push(tf("profile.rule.maxLengthSummary", { value: rule.maxLength }));
  if (rule.default != null && String(rule.default).trim() !== "") {
    parts.push(tf("profile.rule.defaultSummary", { value: rule.default }));
  }
  return parts.length ? parts.join(", ") : t("profile.rule.locationOnly");
}

function profileTypeLabel(type) {
  return translationOrEmpty(`profile.type.${type}`) || String(type || "");
}

function startProfileProgress() {
  if (activeProfileController) activeProfileController.abort();
  activeProfileController = new AbortController();
  if (profileProgressTimer) window.clearInterval(profileProgressTimer);
  profileProgressStartedAt = performance.now();
  profileProgressEventCount = 0;
  profileLoading = true;
  runProfileButton.disabled = true;
  cancelProfileButton.hidden = false;
  cancelProfileButton.disabled = false;
  document.body.dataset.profileProgress = "running";
  document.body.dataset.profileElapsedMs = "0";
  document.body.dataset.profileProgressEvents = "0";
  document.body.dataset.profileProgressPhase = "";
  document.body.dataset.profileProgressRows = "0";
  document.body.dataset.profileProfileRows = "0";
  document.body.dataset.profileValidationRows = "0";
  updateProfileProgressStatus();
  profileProgressTimer = window.setInterval(updateProfileProgressStatus, 250);
  return activeProfileController;
}

function updateProfileProgressStatus() {
  const elapsed = profileElapsedMs();
  document.body.dataset.profileElapsedMs = String(Math.round(elapsed));
  const phase = document.body.dataset.profileProgressPhase || "";
  const rows = Number(document.body.dataset.profileProgressRows || 0);
  status.textContent = phase && rows > 0
    ? tf("profile.status.runningRows", {
        phase: profileProgressPhaseLabel(phase),
        rows: formatCount(rows),
        seconds: formatElapsedSeconds(elapsed),
      })
    : tf("profile.status.runningElapsed", { seconds: formatElapsedSeconds(elapsed) });
}

function profileElapsedMs() {
  return profileProgressStartedAt ? Math.max(0, performance.now() - profileProgressStartedAt) : 0;
}

function stopProfileProgressTimer() {
  if (profileProgressTimer) {
    window.clearInterval(profileProgressTimer);
    profileProgressTimer = 0;
  }
  const elapsed = profileElapsedMs();
  document.body.dataset.profileElapsedMs = String(Math.round(elapsed));
  return elapsed;
}

function finishProfileProgress(controller) {
  if (activeProfileController !== controller) return;
  stopProfileProgressTimer();
  activeProfileController = null;
  profileLoading = false;
  runProfileButton.disabled = false;
  cancelProfileButton.hidden = true;
  cancelProfileButton.disabled = true;
  if (document.body.dataset.profileProgress === "running") {
    document.body.dataset.profileProgress = "idle";
  }
}

function cancelProfileRequest() {
  if (!activeProfileController) return;
  activeProfileController.abort();
  const elapsed = stopProfileProgressTimer();
  activeProfileController = null;
  profileLoading = false;
  runProfileButton.disabled = false;
  cancelProfileButton.hidden = true;
  cancelProfileButton.disabled = true;
  document.body.dataset.profileProgress = "canceled";
  status.textContent = tf("profile.status.canceledElapsed", { seconds: formatElapsedSeconds(elapsed) });
}

function profileProgressPhaseLabel(phase) {
  return translationOrEmpty(`profile.progress.${phase}`) || phase || t("profile.loading");
}

function applyProfileProgressEvent(event) {
  if (!event || event.type !== "progress") return;
  const phase = String(event.phase || "");
  const rows = Math.max(0, Number(event.rows || 0));
  profileProgressEventCount++;
  document.body.dataset.profileProgressEvents = String(profileProgressEventCount);
  document.body.dataset.profileProgressPhase = phase;
  document.body.dataset.profileProgressRows = String(rows);
  if (phase === "profile") document.body.dataset.profileProfileRows = String(rows);
  if (phase === "validation") document.body.dataset.profileValidationRows = String(rows);
  document.body.dataset.profileProgressDone = event.done ? `${phase}:${rows}` : "";
  updateProfileProgressStatus();
}

function applyProfileProgressSummary(progress) {
  if (!progress) return;
  document.body.dataset.profileProfileRows = String(progress.profileRows ?? 0);
  document.body.dataset.profileValidationRows = String(progress.validationRows ?? 0);
  document.body.dataset.profileProgressTotalRows = String(progress.totalRows ?? 0);
  document.body.dataset.profileProgressPasses = String(progress.passes ?? 0);
  document.body.dataset.profileProgressEvents = String(progress.events ?? profileProgressEventCount);
}

async function readProfileResponse(response) {
  const contentType = response.headers.get("Content-Type") || "";
  if (!contentType.includes("application/x-ndjson") || !response.body) {
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error ?? "profile failed");
    return payload;
  }
  if (!response.ok) {
    const payload = await response.json();
    throw new Error(payload.error ?? "profile failed");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let result = null;
  const consumeLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const event = JSON.parse(trimmed);
    if (event.type === "progress") {
      applyProfileProgressEvent(event);
    } else if (event.type === "result") {
      result = event.result;
    } else if (event.type === "error") {
      throw new Error(event.error || "profile failed");
    }
  };
  while (true) {
    const { value, done } = await reader.read();
    buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) consumeLine(line);
    if (done) break;
  }
  consumeLine(buffer);
  if (!result) throw new Error("profile stream ended without a result");
  return result;
}

async function loadProfile(force = false) {
  if (!ensureWholeDocumentAccess()) return;
  if (!documentId || profileLoading) return;
  if (profileData && !force) {
    renderProfile(profileData);
    return;
  }
  const controller = startProfileProgress();
  profileSummary.replaceChildren(summaryNode(t("profile.summary.status"), t("profile.loading")));
  profileColumns.replaceChildren(emptyProfileNode(t("profile.columns.loading")));
  profileIssues.replaceChildren(emptyProfileNode(t("profile.issues.loading")));
  try {
    const schema = activeProfileSchema();
    syncProfileSchemaControls();
    const response = await fetch("/api/profile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({ documentId, schema, streamProgress: true, progressInterval: 1000 }),
    });
    const payload = await readProfileResponse(response);
    profileData = payload;
    document.body.dataset.profileStreamed = String(Boolean(payload.streamed));
    applyProfileProgressSummary(payload.progress);
    renderProfile(payload);
    updateInspector();
    const elapsed = stopProfileProgressTimer();
    const progress = payload.progress || {};
    const statusKey = progress.profileRows || progress.validationRows
      ? "profile.status.completeTimedRows"
      : "profile.status.completeTimed";
    status.textContent = tf(statusKey, {
      rows: formatCount(payload.rows ?? 0),
      columns: formatCount(payload.columns?.length ?? 0),
      issues: formatCount(payload.issues?.length ?? 0),
      seconds: formatElapsedSeconds(elapsed),
      profileRows: formatCount(progress.profileRows ?? 0),
      validationRows: formatCount(progress.validationRows ?? 0),
    });
  } catch (error) {
    if (error.name === "AbortError") {
      if (!activeProfileController || activeProfileController === controller) {
        const elapsed = stopProfileProgressTimer();
        document.body.dataset.profileProgress = "canceled";
        status.textContent = tf("profile.status.canceledElapsed", { seconds: formatElapsedSeconds(elapsed) });
      }
      return;
    }
    status.textContent = tf("profile.status.failed", { message: error.message });
    profileColumns.replaceChildren(emptyProfileNode(error.message));
    profileIssues.replaceChildren(emptyProfileNode(t("profile.empty.noValidation")));
  } finally {
    finishProfileProgress(controller);
  }
}

function renderProfile(result) {
  syncProfileSchemaControls();
  const issues = result.issues ?? [];
  const errorCount = issues.filter((issue) => issue.severity === "error").length;
  const warningCount = issues.filter((issue) => issue.severity === "warning").length;
  const summaryNodes = [
    summaryNode(t("profile.summary.rows"), result.rows ?? 0),
    summaryNode(t("profile.summary.columns"), result.columns?.length ?? 0),
    summaryNode(t("profile.summary.errors"), errorCount),
    summaryNode(t("profile.summary.warnings"), warningCount),
  ];
  if (result.schemaRules) summaryNodes.push(summaryNode(t("profile.summary.rules"), result.schemaRules));
  if (result.progress?.passes) {
    summaryNodes.push(summaryNode(t("profile.summary.progress"), tf("profile.summary.progressValue", {
      passes: formatCount(result.progress.passes),
      rows: formatCount((result.progress.profileRows ?? 0) + (result.progress.validationRows ?? 0)),
    })));
  }
  profileSummary.replaceChildren(...summaryNodes);
  document.body.dataset.profileIssueCount = String(issues.length);
  document.body.dataset.profileSchemaIssueCount = String(issues.filter((issue) => String(issue.type || "").startsWith("schema-")).length);
  applyProfileProgressSummary(result.progress);
  renderProfileColumns(result.columns ?? []);
  renderProfileIssues(issues);
}

function renderProfileColumns(columnsProfile) {
  if (!columnsProfile.length) {
    profileColumns.replaceChildren(emptyProfileNode(t("profile.empty.noColumns")));
    return;
  }
  const table = document.createElement("table");
  const thead = document.createElement("thead");
  const headerRow = document.createElement("tr");
  for (const key of [
    "profile.columns.column",
    "profile.columns.type",
    "profile.columns.rows",
    "profile.columns.nulls",
    "profile.columns.distinct",
    "profile.columns.min",
    "profile.columns.max",
    "profile.columns.average",
    "profile.columns.topValues",
  ]) {
    const th = document.createElement("th");
    th.textContent = t(key);
    headerRow.append(th);
  }
  thead.append(headerRow);
  table.append(thead);

  const tbody = document.createElement("tbody");
  for (const profile of columnsProfile) {
    const tr = document.createElement("tr");
    tr.dataset.columnIndex = String(profile.index);
    if (profile.index === sourceColFor(selected.col)) tr.className = "selected-profile-column";
    appendCell(tr, profile.name || `c${profile.index + 1}`);
    appendCell(tr, profileTypeLabel(profile.type) || t("profile.type.unknown"));
    appendCell(tr, formatCount(profile.rows ?? 0));
    appendCell(tr, `${formatCount(profile.nulls ?? 0)} (${formatPercent(profile.nullRatio ?? 0)})`);
    appendCell(tr, formatCount(profile.distinct ?? 0));
    appendCell(tr, profile.min ?? "");
    appendCell(tr, profile.max ?? "");
    appendCell(tr, profile.average == null ? "" : formatNumber(profile.average));
    appendCell(
      tr,
      (profile.topValues ?? [])
        .map((item) => `${item.value || t("profile.value.empty")} x${formatCount(item.count)}`)
        .join("; "),
    );
    tr.addEventListener("click", () => {
      const visibleCol = visibleColForSource(profile.index);
      selected = { row: selected.row, col: visibleCol >= 0 ? visibleCol : selected.col };
      renderProfileColumns(columnsProfile);
      updateInspector();
    });
    tbody.append(tr);
  }
  table.append(tbody);
  profileColumns.replaceChildren(table);
}

function renderProfileIssues(issues) {
  if (!issues.length) {
    profileIssues.replaceChildren(emptyProfileNode(t("profile.empty.noIssues")));
    return;
  }
  const table = document.createElement("table");
  const thead = document.createElement("thead");
  const headerRow = document.createElement("tr");
  for (const key of [
    "profile.issues.severity",
    "profile.issues.type",
    "profile.issues.row",
    "profile.issues.column",
    "profile.issues.message",
    "profile.issues.fix",
  ]) {
    const th = document.createElement("th");
    th.textContent = t(key);
    headerRow.append(th);
  }
  thead.append(headerRow);
  table.append(thead);

  const tbody = document.createElement("tbody");
  for (const issue of issues) {
    const tr = document.createElement("tr");
    tr.className = issue.severity === "error" ? "issue-error" : "issue-warning";
    appendCell(tr, profileSeverityLabel(issue.severity));
    appendCell(tr, issue.type ?? "");
    appendCell(tr, issue.row || "");
    appendCell(tr, issue.col || "");
    appendCell(tr, issue.message ?? "");
    const fixCell = document.createElement("td");
    for (const fix of issue.quickFixes ?? []) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = profileQuickFixLabel(fix);
      button.addEventListener("click", (event) => {
        event.stopPropagation();
        void applyProfileQuickFix(issue, fix);
      });
      fixCell.append(button);
    }
    tr.append(fixCell);
    tr.addEventListener("click", () => {
      void navigateToProfileIssue(issue);
    });
    tbody.append(tr);
  }
  table.append(tbody);
  profileIssues.replaceChildren(table);
}

function issueDisplayRow(issue) {
  if (!issue?.row || sourceRowCount <= 0) return Math.max(0, Math.min(sourceRowCount - 1, selected.row));
  const sourceRow = Math.max(0, Number(issue.row) - 1);
  const mapped = displayRowForSourceRow(sourceRow);
  if (mapped >= 0) return Math.max(0, Math.min(sourceRowCount - 1, mapped));
  return Math.max(0, Math.min(sourceRowCount - 1, sourceRow - dataStartRow));
}

function issueVisibleCol(issue) {
  if (!issue?.col || columns.length === 0) return Math.max(0, Math.min(columns.length - 1, selected.col));
  const visibleCol = visibleColForSource(Number(issue.col) - 1);
  return Math.max(0, Math.min(columns.length - 1, visibleCol >= 0 ? visibleCol : selected.col));
}

function profileSeverityLabel(severity) {
  return translationOrEmpty(`profile.severity.${severity}`) || String(severity || "warning");
}

function profileQuickFixLabel(fix = {}) {
  if (fix.id) {
    const localized = translationOrEmpty(`profile.quickFix.${fix.id}`);
    if (localized) return localized;
  }
  return fix.label ?? t("profile.issues.defaultFix");
}

async function navigateToProfileIssue(issue) {
  if (!documentId || sourceRowCount <= 0 || columns.length === 0) return;
  const row = issueDisplayRow(issue);
  const col = issueVisibleCol(issue);
  selected = { row, col };
  selectionAnchor = { ...selected };
  clearSmartSelectionRanges();
  scrollRangeIntoView({ startRow: row, endRow: row, startCol: col, endCol: col });
  setViewMode("grid");
  await maybeLoadWindow(row);
  draw();
  document.body.dataset.profileIssueSelection = `${issue.type ?? "issue"}:${issue.row || ""}:${issue.col || ""}`;
  status.textContent = tf("profile.status.selectedIssue", {
    type: issue.type ?? "issue",
    row: issue.row || "-",
    column: issue.col || "-",
  });
}

function profileQuickFixEdits(issue, fix) {
  const fixID = typeof fix === "string" ? fix : fix?.id;
  if (fixID === "header.fill" && issue?.col) {
    const col = Number(issue.col) - 1;
    return [{ row: 0, col, value: `Column ${Number(issue.col)}` }];
  }
  if (fixID === "header.unique" && issue?.col) {
    const col = Number(issue.col) - 1;
    return [{ row: 0, col, value: uniqueHeaderNameForSourceCol(col) }];
  }
  if (fixID === "row.pad" && issue?.row && issue?.expected && issue.actual < issue.expected) {
    const row = Number(issue.row) - 1;
    const edits = [];
    for (let col = Number(issue.actual); col < Number(issue.expected); col++) {
      edits.push({ row, col, value: "" });
    }
    return edits;
  }
  if (
    (fixID === "schema.range.clampMin" ||
      fixID === "schema.range.clampMax" ||
      fixID === "schema.enum.useValue" ||
      fixID === "schema.default.use") &&
    issue?.row &&
    issue?.col &&
    typeof fix?.value === "string"
  ) {
    return [{ row: Number(issue.row) - 1, col: Number(issue.col) - 1, value: fix.value }];
  }
  return [];
}

function uniqueHeaderNameForSourceCol(sourceCol) {
  const current = String(columnNameForSource(sourceCol)).trim() || `Column ${sourceCol + 1}`;
  const taken = new Set(
    allColumns
      .filter((column) => column.sourceCol !== sourceCol)
      .map((column) => String(column.name || "").trim().toLowerCase())
      .filter(Boolean),
  );
  if (!taken.has(current.toLowerCase())) return current;
  for (let index = 2; index < 10000; index++) {
    const candidate = `${current} ${index}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return `${current} ${sourceCol + 1}`;
}

function renameSourceColumn(sourceCol, name) {
  for (const column of allColumns) {
    if (column.sourceCol === sourceCol) column.name = name;
  }
  for (const column of columns) {
    if (column.sourceCol === sourceCol) column.name = name;
  }
}

async function applyProfileQuickFix(issue, fix) {
  if (!documentId || readOnly) {
    status.textContent = readOnly ? t("profile.quickFix.readOnly") : t("profile.quickFix.noFile");
    return;
  }
  const fixID = typeof fix === "string" ? fix : fix?.id;
  if (fixID === "schema.column.add") {
    await applyProfileMissingColumnQuickFix(issue, fix);
    return;
  }
  const edits = profileQuickFixEdits(issue, fix);
  if (!edits.length) {
    status.textContent = t("profile.quickFix.unavailable");
    return;
  }
  try {
    const response = await fetch("/api/edit-batch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ documentId, edits }),
    });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error ?? "quick fix failed");
    dirty = true;
    profileData = null;
    resetRowCache();
    windowStart = 0;
    windowEnd = 0;
    windowGeneration++;
    const row = issueDisplayRow(issue);
    await maybeLoadWindow(row);
    applyEditsToLoadedRows(edits);
    if ((fixID === "header.fill" || fixID === "header.unique") && issue?.col) {
      const sourceCol = Number(issue.col) - 1;
      renameSourceColumn(sourceCol, edits[0]?.value ?? columnNameForSource(sourceCol));
    }
    draw();
    document.body.dataset.profileQuickFix = `${fixID}:${edits.length}`;
    status.textContent = tf("profile.quickFix.applied", { count: formatCount(edits.length) });
    await loadProfile(true);
  } catch (error) {
    status.textContent = tf("profile.quickFix.failed", { message: error.message });
  }
}

function profileMissingColumnEdits(issue, fix, sourceCol) {
  const name = String(issue?.rule || "").trim();
  if (!name || !Number.isInteger(sourceCol) || sourceCol < 0) return [];
  const edits = dataStartRow > 0 ? [{ row: 0, col: sourceCol, value: name }] : [];
  const defaultValue = typeof fix?.value === "string" ? fix.value : "";
  if (defaultValue !== "") {
    for (let sourceRow = dataStartRow; sourceRow < dataStartRow + sourceRowCount; sourceRow++) {
      edits.push({ row: sourceRow, col: sourceCol, value: defaultValue });
    }
  }
  return edits;
}

async function applyProfileMissingColumnQuickFix(issue, fix) {
  const name = String(issue?.rule || "").trim();
  if (!name || dataStartRow <= 0) {
    status.textContent = t("profile.quickFix.unavailable");
    return;
  }
  const sourceCol = allColumns.length;
  try {
    const insertResponse = await fetch("/api/column/insert", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ documentId, col: sourceCol }),
    });
    const insertPayload = await insertResponse.json();
    if (!insertResponse.ok) throw new Error(insertPayload.error ?? "add column failed");
    applyMutationPayload(insertPayload, "");
    const edits = profileMissingColumnEdits(issue, fix, sourceCol);
    if (edits.length) {
      const editResponse = await fetch("/api/edit-batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ documentId, edits }),
      });
      const editPayload = await editResponse.json();
      if (!editResponse.ok) throw new Error(editPayload.error ?? "fill column failed");
      dirty = true;
      profileData = null;
      resetRowCache();
      windowStart = 0;
      windowEnd = 0;
      windowGeneration++;
      selected = { row: 0, col: Math.max(0, visibleColForSource(sourceCol)) };
      selectionAnchor = { ...selected };
      await maybeLoadWindow(0);
      applyEditsToLoadedRows(edits);
      renameSourceColumn(sourceCol, name);
    }
    draw();
    document.body.dataset.profileQuickFix = `schema.column.add:${edits.length}:col${sourceCol + 1}`;
    status.textContent = tf("profile.quickFix.applied", { count: formatCount(edits.length) });
    await loadProfile(true);
  } catch (error) {
    status.textContent = tf("profile.quickFix.failed", { message: error.message });
  }
}

function openDiffPanel() {
  if (!ensureWholeDocumentAccess()) return;
  if (metadata?.path && !leftDiffPath.value) {
    leftDiffPath.value = metadata.path;
  }
  if (!rightDiffPath.value) {
    rightDiffPath.value = commandInput.value.trim();
  }
  setViewMode("diff");
}

async function runDiffCompare() {
  if (!ensureWholeDocumentAccess()) return;
  const leftPath = leftDiffPath.value.trim();
  const rightPath = rightDiffPath.value.trim();
  const rightText = diffRightTextMode.checked ? diffRightText.value : "";
  if (!leftPath || (!rightPath && !rightText)) {
    status.textContent = t("diff.status.chooseInputs");
    return;
  }
  status.textContent = t("diff.status.comparing");
  const response = await fetch("/api/diff", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      leftPath,
      rightPath: diffRightTextMode.checked ? "" : rightPath,
      rightText,
      rightLabel: diffRightTextMode.checked ? diffRightTextLabel() : "",
      maxRows: 1000,
      ...currentDiffOptions(),
    }),
  });
  const payload = await response.json();
  if (!response.ok) {
    const message = payload.error ?? "unknown error";
    status.textContent = tf("diff.status.failed", { message });
    diffResult.replaceChildren(emptyDiffNode(message));
    diffRows = [];
    activeDiffIndex = -1;
    lastDiffResult = null;
    updateDiffNavigationState();
    return;
  }
  lastDiffResult = payload;
  renderDiffResult(payload);
  const filterLabel = diffFilterActive()
    ? tf("diff.status.filteredSuffix", { shown: document.body.dataset.diffFilteredRows || "0" })
    : "";
  status.textContent =
    `${tf("diff.status.summary", {
      changed: payload.summary.changed,
      added: payload.summary.added,
      deleted: payload.summary.deleted,
    })}${filterLabel}`;
}

function currentDiffOptions() {
  return {
    ignoreCase: diffIgnoreCase.checked,
    ignoreWhitespace: diffIgnoreWhitespace.checked,
    ignoredColumns: parseColumnList(diffIgnoredColumns.value),
    ignoredColumnNames: parseColumnNames(diffIgnoredColumns.value),
    matchColumnsByName: diffMatchHeaders.checked,
    keyColumn: diffKeyColumn.value.trim(),
  };
}

function diffRightTextLabel() {
  if (diffRightText.dataset.source === "clipboard") return "clipboard";
  if (diffRightText.dataset.source === "local-document") return "local document";
  return "text";
}

function setDiffRightTextMode(enabled) {
  diffRightTextMode.checked = enabled;
  diffRightText.hidden = !enabled;
  if (!enabled) {
    diffRightText.dataset.source = "";
    document.body.dataset.diffTextSource = "";
  } else {
    document.body.dataset.diffTextSource = diffRightText.dataset.source || "text";
  }
}

async function pasteDiffClipboardText() {
  if (!navigator.clipboard?.readText) {
    status.textContent = t("diff.status.clipboardUnavailable");
    setDiffRightTextMode(true);
    diffRightText.focus();
    document.body.dataset.diffClipboard = "unavailable";
    return;
  }
  try {
    const text = await navigator.clipboard.readText();
    if (!text) {
      status.textContent = t("diff.status.clipboardEmpty");
      document.body.dataset.diffClipboard = "empty";
      return;
    }
    setDiffRightTextMode(true);
    diffRightText.value = text;
    diffRightText.dataset.source = "clipboard";
    document.body.dataset.diffTextSource = "clipboard";
    document.body.dataset.diffClipboard = String(text.length);
    rightDiffPath.value = "";
    diffRightText.focus();
    status.textContent = tf("diff.status.clipboardLoaded", { count: text.length.toLocaleString(localeLanguageTag()) });
  } catch (error) {
    status.textContent = tf("diff.status.clipboardFailed", { message: error.message });
    setDiffRightTextMode(true);
    diffRightText.focus();
    document.body.dataset.diffClipboard = "failed";
  }
}

function parseColumnList(value) {
  return parseColumnTokens(value)
    .filter((item) => /^\d+$/.test(item))
    .map((item) => Number.parseInt(item, 10))
    .filter((item) => item > 0);
}

function parseColumnNames(value) {
  return parseColumnTokens(value).filter((item) => !/^\d+$/.test(item));
}

function parseColumnTokens(value) {
  return String(value ?? "")
    .split(",")
    .flatMap((item) => {
      const token = item.trim();
      if (!token) return [];
      if (/^\d+(?:\s+\d+)*$/.test(token)) return token.split(/\s+/);
      return [token];
    });
}

function renderDiffResult(result) {
  const summary = result.summary ?? {};
  const allRows = Array.isArray(result.rows) ? result.rows : [];
  const filteredRows = filteredDiffRows(allRows);
  diffRows = [];
  activeDiffIndex = -1;
  diffSummary.replaceChildren(
    summaryNode(t("diff.summary.unchanged"), summary.unchanged ?? 0),
    summaryNode(t("diff.summary.changed"), summary.changed ?? 0),
    summaryNode(t("diff.summary.added"), summary.added ?? 0),
    summaryNode(t("diff.summary.deleted"), summary.deleted ?? 0),
    summaryNode(t("diff.summary.shown"), filteredRows.length),
  );
  document.body.dataset.diffFilterStatus = diffStatusFilter?.value || "all";
  document.body.dataset.diffFilterQuery = diffSearchInput?.value.trim() || "";
  document.body.dataset.diffSort = diffSortSelect?.value || "source";
  document.body.dataset.diffSortDirection = diffSortDirection();
  document.body.dataset.diffFilteredRows = String(filteredRows.length);
  if (!allRows.length) {
    diffResult.replaceChildren(emptyDiffNode(t("diff.empty.none")));
    updateDiffNavigationState();
    return;
  }
  if (!filteredRows.length) {
    diffResult.replaceChildren(emptyDiffNode(t("diff.empty.filtered")));
    updateDiffNavigationState();
    return;
  }
  const table = document.createElement("table");
  const thead = document.createElement("thead");
  const tr = document.createElement("tr");
  for (const key of [
    "diff.table.status",
    "diff.table.leftRow",
    "diff.table.left",
    "diff.table.rightRow",
    "diff.table.right",
    "diff.table.changedCells",
    "diff.table.actions",
  ]) {
    const th = document.createElement("th");
    th.textContent = t(key);
    tr.append(th);
  }
  thead.append(tr);
  table.append(thead);
  const tbody = document.createElement("tbody");
  filteredRows.forEach(({ row, index }) => {
    const tr = document.createElement("tr");
    tr.className = row.status;
    if (row.status !== "unchanged") {
      tr.dataset.diffIndex = String(diffRows.length);
      tr.dataset.resultIndex = String(index);
      diffRows.push(tr);
    }
    appendCell(tr, localizedDiffStatus(row.status));
    appendCell(tr, row.leftRow ?? "");
    appendCell(tr, (row.leftRecord ?? []).join(" | "));
    appendCell(tr, row.rightRow ?? "");
    appendCell(tr, (row.rightRecord ?? []).join(" | "));
    const cells = document.createElement("td");
    cells.className = "diff-cells";
    appendChangedCells(cells, row);
    tr.append(cells);
    const actions = document.createElement("td");
    actions.className = "diff-actions";
    appendDiffActions(actions, row, index);
    tr.append(actions);
    tbody.append(tr);
  });
  table.append(tbody);
  diffResult.replaceChildren(table);
  updateDiffNavigationState();
  if (diffRows.length > 0) activateDiffRow(0, false);
}

function filteredDiffRows(rows) {
  const filter = diffStatusFilter?.value || "all";
  const query = (diffSearchInput?.value || "").trim().toLowerCase();
  const filtered = rows
    .map((row, index) => ({ row, index }))
    .filter(({ row }) => diffRowMatchesStatus(row, filter))
    .filter(({ row }) => !query || diffRowSearchText(row).toLowerCase().includes(query));
  return sortedDiffRows(filtered);
}

function diffRowMatchesStatus(row, filter) {
  const statusValue = String(row?.status || "");
  switch (filter) {
    case "differences":
      return statusValue !== "unchanged";
    case "changed":
    case "added":
    case "deleted":
    case "unchanged":
      return statusValue === filter;
    default:
      return true;
  }
}

function diffRowSearchText(row) {
  const changed = (row.changedCells ?? [])
    .map((cell) => [`c${cell.col}`, cell.left, cell.right].join(" "))
    .join(" ");
  return [
    row.status,
    localizedDiffStatus(row.status),
    row.leftRow,
    row.rightRow,
    ...(row.leftRecord ?? []),
    ...(row.rightRecord ?? []),
    changed,
  ].join(" ");
}

function sortedDiffRows(items) {
  const sort = diffSortSelect?.value || "source";
  const direction = diffSortDirection() === "desc" ? -1 : 1;
  const next = [...items];
  next.sort((left, right) => {
    const missing = compareDiffSortMissing(left, right, sort);
    if (missing !== 0) return missing;
    const compared = compareDiffRows(left, right, sort);
    if (compared !== 0) return compared * direction;
    return left.index - right.index;
  });
  return next;
}

function compareDiffRows(left, right, sort) {
  if (sort === "status") {
    return diffStatusRank(left.row?.status) - diffStatusRank(right.row?.status);
  }
  if (sort === "leftRow") {
    return compareNullableNumbers(left.row?.leftRow, right.row?.leftRow);
  }
  if (sort === "rightRow") {
    return compareNullableNumbers(left.row?.rightRow, right.row?.rightRow);
  }
  if (sort === "leftText") {
    return compareDiffText(diffRecordText(left.row?.leftRecord), diffRecordText(right.row?.leftRecord));
  }
  if (sort === "rightText") {
    return compareDiffText(diffRecordText(left.row?.rightRecord), diffRecordText(right.row?.rightRecord));
  }
  return left.index - right.index;
}

function compareDiffSortMissing(left, right, sort) {
  let leftMissing = false;
  let rightMissing = false;
  if (sort === "leftRow") {
    leftMissing = !Number.isFinite(Number(left.row?.leftRow));
    rightMissing = !Number.isFinite(Number(right.row?.leftRow));
  } else if (sort === "rightRow") {
    leftMissing = !Number.isFinite(Number(left.row?.rightRow));
    rightMissing = !Number.isFinite(Number(right.row?.rightRow));
  } else if (sort === "leftText") {
    leftMissing = !diffRecordText(left.row?.leftRecord);
    rightMissing = !diffRecordText(right.row?.leftRecord);
  } else if (sort === "rightText") {
    leftMissing = !diffRecordText(left.row?.rightRecord);
    rightMissing = !diffRecordText(right.row?.rightRecord);
  }
  if (leftMissing && rightMissing) return 0;
  if (leftMissing) return 1;
  if (rightMissing) return -1;
  return 0;
}

function diffStatusRank(statusValue) {
  switch (statusValue) {
    case "changed":
      return 0;
    case "added":
      return 1;
    case "deleted":
      return 2;
    case "unchanged":
      return 3;
    default:
      return 4;
  }
}

function localizedDiffStatus(statusValue) {
  return translationOrEmpty(`diff.status.${statusValue}`) || String(statusValue || "");
}

function compareNullableNumbers(left, right) {
  return Number(left) - Number(right);
}

function diffRecordText(record) {
  return (record ?? []).join(" ");
}

function compareDiffText(left, right) {
  return left.localeCompare(right, undefined, {
    numeric: true,
    sensitivity: "base",
  });
}

function diffSortDirection() {
  return diffSortDirectionButton?.dataset.direction === "desc" ? "desc" : "asc";
}

function setDiffSortDirection(direction) {
  const normalized = direction === "desc" ? "desc" : "asc";
  if (!diffSortDirectionButton) return;
  diffSortDirectionButton.dataset.direction = normalized;
  diffSortDirectionButton.textContent = normalized === "desc" ? t("diff.sort.desc") : t("diff.sort.asc");
  diffSortDirectionButton.setAttribute("aria-pressed", String(normalized === "desc"));
  const label = normalized === "desc" ? t("diff.sortDescending") : t("diff.sortAscending");
  diffSortDirectionButton.title = label;
  diffSortDirectionButton.setAttribute("aria-label", label);
}

function toggleDiffSortDirection() {
  setDiffSortDirection(diffSortDirection() === "desc" ? "asc" : "desc");
  applyDiffResultFilters();
}

function diffFilterActive() {
  return (diffStatusFilter?.value || "all") !== "all" || Boolean(diffSearchInput?.value.trim());
}

function applyDiffResultFilters() {
  if (!lastDiffResult) {
    document.body.dataset.diffFilterStatus = diffStatusFilter?.value || "all";
    document.body.dataset.diffFilterQuery = diffSearchInput?.value.trim() || "";
    return;
  }
  renderDiffResult(lastDiffResult);
  const shown = Number(document.body.dataset.diffFilteredRows || 0);
  const total = Array.isArray(lastDiffResult.rows) ? lastDiffResult.rows.length : 0;
  status.textContent = diffFilterActive()
    ? tf("diff.status.filterShown", { shown: formatCount(shown), total: formatCount(total) })
    : tf("diff.status.filterCleared", { total: formatCount(total) });
}

function clearDiffResultFilters() {
  if (diffStatusFilter) diffStatusFilter.value = "all";
  if (diffSearchInput) diffSearchInput.value = "";
  applyDiffResultFilters();
}

function updateDiffNavigationState() {
  const disabled = diffRows.length === 0;
  diffPrevButton.disabled = disabled;
  diffNextButton.disabled = disabled;
  document.body.dataset.diffCount = String(diffRows.length);
  document.body.dataset.activeDiff = activeDiffIndex >= 0 ? String(activeDiffIndex + 1) : "";
}

function activateDiffRow(index, scroll = true) {
  if (diffRows.length === 0) return;
  const nextIndex = ((index % diffRows.length) + diffRows.length) % diffRows.length;
  if (activeDiffIndex >= 0 && diffRows[activeDiffIndex]) {
    diffRows[activeDiffIndex].classList.remove("active-diff");
  }
  activeDiffIndex = nextIndex;
  const row = diffRows[activeDiffIndex];
  row.classList.add("active-diff");
  if (scroll) {
    row.scrollIntoView({ block: "nearest" });
  }
  updateDiffNavigationState();
  status.textContent = tf("diff.status.active", { current: activeDiffIndex + 1, total: diffRows.length });
}

function applyDiffURLGoto(side, location) {
  const targetSide = side === "right" ? "right" : "left";
  const targetRow = Number.parseInt(String(location?.startRow || ""), 10);
  document.body.dataset.diffGotoSide = targetSide;
  document.body.dataset.diffGotoRow = Number.isFinite(targetRow) && targetRow > 0 ? String(targetRow) : "";
  if (!lastDiffResult || !Array.isArray(lastDiffResult.rows) || !Number.isFinite(targetRow) || targetRow <= 0) {
    document.body.dataset.diffGotoActive = "invalid";
    return false;
  }
  const rowKey = targetSide === "right" ? "rightRow" : "leftRow";
  const resultIndex = lastDiffResult.rows.findIndex((row) => Number(row?.[rowKey]) === targetRow && row?.status !== "unchanged");
  if (resultIndex < 0) {
    document.body.dataset.diffGotoActive = "not-found";
    return false;
  }
  const diffIndex = diffRows.findIndex((row) => Number(row.dataset.resultIndex) === resultIndex);
  if (diffIndex < 0) {
    document.body.dataset.diffGotoActive = "filtered";
    return false;
  }
  activateDiffRow(diffIndex);
  document.body.dataset.diffGotoActive = `${targetSide}:${targetRow}:${resultIndex}`;
  status.textContent = tf("diff.status.goto", {
    side: localizedDiffSide(targetSide),
    row: formatCount(targetRow),
  });
  return true;
}

function navigateDiff(direction) {
  if (viewMode !== "diff" || diffRows.length === 0) return false;
  activateDiffRow(activeDiffIndex < 0 ? 0 : activeDiffIndex + direction);
  return true;
}

function appendDiffActions(container, row, resultIndex) {
  if (row.status === "unchanged") return;
  appendDiffOpenSourceActions(container, row);
  const rowButton = document.createElement("button");
  rowButton.type = "button";
  rowButton.textContent =
    row.status === "added"
      ? t("diff.action.insertRow")
      : row.status === "deleted"
        ? t("diff.action.deleteLeft")
        : t("diff.action.applyRow");
  rowButton.title = t("diff.action.applyRightRowToLeft");
  rowButton.addEventListener("click", () => mergeDiffChange(resultIndex, "row", 0, "right-to-left"));
  container.append(rowButton);

  if (!diffRightTextMode.checked) {
    const leftButton = document.createElement("button");
    leftButton.type = "button";
    leftButton.textContent =
      row.status === "added"
        ? t("diff.action.deleteRight")
        : row.status === "deleted"
          ? t("diff.action.insertRight")
          : t("diff.action.applyLeftRow");
    leftButton.title = t("diff.action.applyLeftRowToRight");
    leftButton.addEventListener("click", () => mergeDiffChange(resultIndex, "row", 0, "left-to-right"));
    container.append(leftButton);
  }

  if (row.status !== "changed") return;
  for (const cell of row.changedCells ?? []) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = `c${cell.col}`;
    button.title = tf("diff.action.applyRightCellToLeft", { col: cell.col });
    button.addEventListener("click", () => mergeDiffChange(resultIndex, "cell", cell.col, "right-to-left"));
    container.append(button);
    if (!diffRightTextMode.checked) {
      const leftButton = document.createElement("button");
      leftButton.type = "button";
      leftButton.textContent = `L c${cell.col}`;
      leftButton.title = tf("diff.action.applyLeftCellToRight", { col: cell.col });
      leftButton.addEventListener("click", () => mergeDiffChange(resultIndex, "cell", cell.col, "left-to-right"));
      container.append(leftButton);
    }
  }
}

function appendDiffOpenSourceActions(container, row) {
  const leftRow = Number(row.leftRow);
  if (Number.isFinite(leftRow) && leftRow >= 1) {
    const leftButton = document.createElement("button");
    leftButton.type = "button";
    leftButton.textContent = t("diff.action.openLeftShort");
    leftButton.title = tf("diff.action.openLeftRow", { row: leftRow });
    leftButton.dataset.diffAction = "open-left-row";
    leftButton.addEventListener("click", () => openDiffSourceRow("left", leftRow));
    container.append(leftButton);
  }
  const rightRow = Number(row.rightRow);
  if (!diffRightTextMode.checked && Number.isFinite(rightRow) && rightRow >= 1) {
    const rightButton = document.createElement("button");
    rightButton.type = "button";
    rightButton.textContent = t("diff.action.openRightShort");
    rightButton.title = tf("diff.action.openRightRow", { row: rightRow });
    rightButton.dataset.diffAction = "open-right-row";
    rightButton.addEventListener("click", () => openDiffSourceRow("right", rightRow));
    container.append(rightButton);
  }
}

async function openDiffSourceRow(side, row) {
  const path = side === "right" ? rightDiffPath.value.trim() : leftDiffPath.value.trim();
  if (!path || !Number.isFinite(row) || row < 1) return;
  const label = side === "right" ? "right" : "left";
  try {
    await openPath(path, {
      applyRules: false,
      location: { startRow: row, startCol: 1, endRow: row, endCol: 1 },
    });
    setViewMode("grid");
    document.body.dataset.diffOpenSource = `${label}:${row}`;
    status.textContent = tf("diff.status.openedSource", { side: label, row: formatCount(row) });
  } catch (error) {
    status.textContent = tf("diff.status.openSourceFailed", { message: error.message });
  }
}

async function mergeDiffChange(resultIndex, mode, col, direction = "right-to-left") {
  const leftPath = leftDiffPath.value.trim();
  const rightPath = rightDiffPath.value.trim();
  const rightText = diffRightTextMode.checked ? diffRightText.value : "";
  if (!leftPath || (!rightPath && !rightText)) return;
  status.textContent = t("diff.status.applying");
  const response = await fetch("/api/diff-merge", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      leftPath,
      rightPath: diffRightTextMode.checked ? "" : rightPath,
      rightText,
      rightLabel: diffRightTextMode.checked ? diffRightTextLabel() : "",
      resultIndex,
      mode,
      col,
      direction,
      ...currentDiffOptions(),
    }),
  });
  const payload = await response.json();
  if (!response.ok) {
    status.textContent = tf("diff.status.mergeFailed", { message: payload.error ?? "unknown error" });
    return;
  }
  const backup = payload.save?.backupPath ? tf("diff.status.mergeBackupSuffix", { path: payload.save.backupPath }) : "";
  status.textContent = tf("diff.status.merged", { applied: payload.applied, backup });
  await runDiffCompare();
}

function diffSidePath(side) {
  return side === "right" ? rightDiffPath.value.trim() : leftDiffPath.value.trim();
}

function diffSideRow(row, side) {
  return Number(side === "right" ? row.rightRow : row.leftRow);
}

function localizedDiffSide(side) {
  return side === "right" ? t("diff.side.right") : t("diff.side.left");
}

async function editDiffCell(side, row, col, value, previousValue) {
  const path = diffSidePath(side);
  if (!path || !Number.isFinite(row) || row < 1 || !Number.isFinite(col) || col < 1) return;
  if (value === previousValue) {
    status.textContent = t("diff.status.editNoChange");
    return;
  }
  const sideLabel = localizedDiffSide(side);
  status.textContent = tf("diff.status.editingCell", { side: sideLabel, row: formatCount(row), col: formatCount(col) });
  try {
    const response = await fetch("/api/diff-edit-cell", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path, row, col, value }),
    });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error ?? "diff edit failed");
    document.body.dataset.diffEditCell = `${side}:${row}:${col}`;
    document.body.dataset.diffEditValue = value;
    document.body.dataset.diffEditBackup = payload.save?.backupPath || "";
    delete document.body.dataset.diffEditError;
    await runDiffCompare();
    const backup = payload.save?.backupPath ? tf("diff.status.backupSuffix", { path: payload.save.backupPath }) : "";
    status.textContent = tf("diff.status.editedCell", {
      side: sideLabel,
      row: formatCount(row),
      col: formatCount(col),
      backup,
    });
  } catch (error) {
    document.body.dataset.diffEditCell = "failed";
    document.body.dataset.diffEditError = error.message;
    status.textContent = tf("diff.status.editFailed", { message: error.message });
  }
}

function appendChangedCells(container, row) {
  const changedCells = row.changedCells ?? [];
  if (!changedCells.length) return;
  changedCells.forEach((cell, index) => {
    if (index > 0) container.append(document.createTextNode(" "));
    const item = document.createElement("span");
    item.className = "diff-cell-change";
    item.append(document.createTextNode(`c${cell.col}: `));
    appendDiffSpans(item, cell.leftSpans, cell.left);
    item.append(document.createTextNode(" -> "));
    appendDiffSpans(item, cell.rightSpans, cell.right);
    const editors = document.createElement("span");
    editors.className = "diff-cell-editors";
    appendDiffCellEditor(editors, row, cell, "left");
    appendDiffCellEditor(editors, row, cell, "right");
    if (editors.childElementCount > 0) item.append(editors);
    container.append(item);
  });
}

function appendDiffCellEditor(container, row, cell, side) {
  if (side === "right" && diffRightTextMode.checked) return;
  const sourceRow = diffSideRow(row, side);
  if (!Number.isFinite(sourceRow) || sourceRow < 1 || !diffSidePath(side)) return;
  const col = Number(cell.col);
  if (!Number.isFinite(col) || col < 1) return;
  const value = side === "right" ? (cell.right ?? "") : (cell.left ?? "");
  const wrapper = document.createElement("span");
  wrapper.className = "diff-cell-editor";
  const label = document.createElement("span");
  label.textContent = side === "right" ? t("diff.edit.rightShort") : t("diff.edit.leftShort");
  const input = document.createElement("input");
  input.type = "text";
  input.value = value;
  input.dataset.diffEditSide = side;
  input.dataset.diffEditRow = String(sourceRow);
  input.dataset.diffEditCol = String(col);
  input.setAttribute(
    "aria-label",
    side === "right"
      ? tf("diff.action.editRightCell", { row: sourceRow, col })
      : tf("diff.action.editLeftCell", { row: sourceRow, col }),
  );
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = t("diff.action.editCell");
  button.title =
    side === "right"
      ? tf("diff.action.editRightCell", { row: sourceRow, col })
      : tf("diff.action.editLeftCell", { row: sourceRow, col });
  const submit = () => editDiffCell(side, sourceRow, col, input.value, value);
  button.addEventListener("click", submit);
  input.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    submit();
  });
  wrapper.append(label, input, button);
  container.append(wrapper);
}

function appendDiffSpans(container, spans, fallback) {
  const source = spans?.length ? spans : [{ text: fallback ?? "", changed: true }];
  for (const span of source) {
    const node = document.createElement("span");
    node.textContent = span.text;
    if (span.changed) node.className = "diff-inline-change";
    container.append(node);
  }
}

function appendCell(row, value) {
  const cell = document.createElement("td");
  cell.textContent = String(value);
  row.append(cell);
}

function summaryNode(label, value) {
  const node = document.createElement("span");
  const strong = document.createElement("strong");
  strong.textContent = value.toLocaleString();
  node.append(label, " ", strong);
  return node;
}

function emptyDiffNode(message) {
  const node = document.createElement("div");
  node.className = "diff-empty";
  node.textContent = message;
  return node;
}

function emptyProfileNode(message) {
  const node = document.createElement("div");
  node.className = "profile-empty";
  node.textContent = message;
  return node;
}

function formatCount(value) {
  return Number(value || 0).toLocaleString();
}

function formatPercent(value) {
  return `${(Number(value || 0) * 100).toFixed(1)}%`;
}

function formatNumber(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return "";
  return number.toLocaleString(undefined, { maximumFractionDigits: 3 });
}

function formatElapsedSeconds(milliseconds) {
  const seconds = Math.max(0, Number(milliseconds || 0)) / 1000;
  if (seconds < 10) return seconds.toFixed(1);
  return Math.round(seconds).toLocaleString();
}

function formatBackupSize(value) {
  const bytes = Number(value || 0);
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${formatCount(bytes)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let scaled = bytes;
  let unit = units[0];
  for (const nextUnit of units) {
    scaled /= 1024;
    unit = nextUnit;
    if (scaled < 1024) break;
  }
  return `${scaled.toLocaleString(undefined, { maximumFractionDigits: scaled >= 10 ? 1 : 2 })} ${unit}`;
}

function formatBackupTime(value) {
  const milliseconds = Number(value || 0) / 1_000_000;
  if (!Number.isFinite(milliseconds) || milliseconds <= 0) return "unknown";
  return new Date(milliseconds).toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function renderSQLResult(result) {
  const resultColumns = sqlResultColumns(result);
  const resultRows = result.rows ?? [];
  if (!resultColumns.length && !resultRows.length) {
    sqlResult.replaceChildren(emptySQLNode(t("sql.empty.rows")));
    clearSQLResultSelection();
    syncSQLResultActions();
    return;
  }
  const table = document.createElement("table");
  const thead = document.createElement("thead");
  const headerRow = document.createElement("tr");
  for (const column of resultColumns) {
    const th = document.createElement("th");
    th.textContent = column;
    headerRow.append(th);
  }
  thead.append(headerRow);
  table.append(thead);

  const tbody = document.createElement("tbody");
  resultRows.forEach((row, rowIndex) => {
    const tr = document.createElement("tr");
    for (let colIndex = 0; colIndex < resultColumns.length; colIndex++) {
      const td = document.createElement("td");
      td.textContent = row[colIndex] ?? "";
      td.tabIndex = 0;
      td.dataset.sqlRow = String(rowIndex);
      td.dataset.sqlCol = String(colIndex);
      td.setAttribute("aria-selected", "false");
      tr.append(td);
    }
    tbody.append(tr);
  });
  if (resultRows.length === 0) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = Math.max(1, resultColumns.length);
    td.className = "sql-empty";
    td.textContent = t("sql.empty.rows");
    tr.append(td);
    tbody.append(tr);
  }
  table.append(tbody);
  sqlResult.replaceChildren(table);
  syncSQLResultSelection();
  syncSQLResultActions();
}

function emptySQLNode(message) {
  const node = document.createElement("div");
  node.className = "sql-empty";
  node.textContent = message;
  return node;
}

canvas.addEventListener(
  "wheel",
  (event) => {
    event.preventDefault();
    closeColumnMenu();
    closeGridContextMenu();
    const maxX = maxHorizontalScroll();
    applyVerticalWheelDelta(event.deltaY);
    scrollX = Math.max(0, Math.min(maxX, scrollX + event.deltaX));
    if (editing) commitEditor();
    draw();
  },
  { passive: false },
);

canvas.addEventListener("contextmenu", openGridContextMenu);

canvas.addEventListener("mousedown", (event) => {
  canvas.focus();
  if (event.button !== 0) return;
  closeGridContextMenu();
  if (!documentId || columns.length === 0 || totalRows === 0) return;
  const rect = canvas.getBoundingClientRect();
  const x = event.clientX - rect.left;
  const y = event.clientY - rect.top;
  if (fillHandleAt(x, y)) {
    event.preventDefault();
    if (editing) commitEditor();
    closeColumnMenu();
    startFillDrag();
    return;
  }
  const resizeCol = headerResizeColumnAt(x, y);
  if (resizeCol >= 0) {
    event.preventDefault();
    if (editing) commitEditor();
    startColumnResize(resizeCol, event.clientX);
    return;
  }
  if (event.metaKey || event.ctrlKey) {
    const link = cellLinkAtPoint(x, y);
    if (link.href) {
      event.preventDefault();
      openCellLinkWithPrompt(link);
      return;
    }
  }
  const smartGesture = smartSelectionGestureForEvent(event);
  if (y < headerHeight) {
    const col = columnAt(x);
    if (x < rowNumberWidth) {
      event.preventDefault();
      if (editing) commitEditor();
      closeColumnMenu();
      if (smartGesture) startSmartSelectionGesture(smartGesture);
      else clearSmartSelectionRanges();
      setHeaderInSelection(event.altKey);
      selectAllBodyCells();
      draggingSelection = false;
      dragSelectionMode = "cell";
      if (smartGesture) {
        finishSmartSelectionGesture();
        return;
      }
      draw();
      status.textContent = event.altKey
        ? "Selected all body cells with headers"
        : "Selected all body cells";
      return;
    }
    if (x >= rowNumberWidth && col >= 0) {
      event.preventDefault();
      if (editing) commitEditor();
      if (isHeaderMenuTarget(x, col)) {
        openColumnMenu(col, event.clientX, rect.top + headerHeight + 4);
      } else {
        closeColumnMenu();
        if (!readOnly && !event.shiftKey && !event.altKey && !smartGesture && isWholeColumnSelected(col)) {
          startColumnReorder(col, event);
          return;
        }
        if (smartGesture) startSmartSelectionGesture(smartGesture);
        setHeaderInSelection(event.altKey);
        selectColumnRange(col, smartGesture ? false : event.shiftKey);
        draggingSelection = true;
        dragSelectionMode = "column";
        draw();
      }
    }
    return;
  }
  closeColumnMenu();
  if (x < rowNumberWidth) {
    event.preventDefault();
    if (editing) commitEditor();
    const row = rowAt(y);
    if (!readOnly && !event.shiftKey && !event.altKey && !smartGesture && isWholeRowSelected(row)) {
      startRowReorder(row, event);
      return;
    }
    if (smartGesture) startSmartSelectionGesture(smartGesture);
    setHeaderInSelection(event.altKey);
    selectRowRange(row, smartGesture ? false : event.shiftKey);
    draggingSelection = true;
    dragSelectionMode = "row";
    draw();
    return;
  }
  const row = Math.floor((y - headerHeight + scrollY) / rowHeight);
  const col = columnAt(x);
  if (row >= 0 && row < totalRows && col >= 0) {
    event.preventDefault();
    if (smartGesture) startSmartSelectionGesture(smartGesture);
    selected = { row, col };
    if (!event.shiftKey || smartGesture) {
      selectionAnchor = { ...selected };
    }
    draggingSelection = true;
    dragSelectionMode = "cell";
    if (editing) commitEditor();
    draw();
  }
});

window.addEventListener("mousemove", (event) => {
  if (draggingFillHandle) {
    event.preventDefault();
    updateFillDrag(event);
    return;
  }
  if (resizingColumn >= 0) {
    event.preventDefault();
    updateColumnResize(event.clientX);
    return;
  }
  if (pendingColumnReorder) {
    event.preventDefault();
    updateColumnReorder(event);
    return;
  }
  if (pendingRowReorder) {
    event.preventDefault();
    updateRowReorder(event);
    return;
  }
  if (draggingSelection) {
    event.preventDefault();
    updateDragSelection(event);
    return;
  }
  updateCanvasHover(event);
});

window.addEventListener("mouseup", () => {
  if (draggingFillHandle) {
    finishFillDrag();
    return;
  }
  if (resizingColumn >= 0) {
    finishColumnResize();
    return;
  }
  if (pendingColumnReorder) {
    void finishColumnReorder();
    return;
  }
  if (pendingRowReorder) {
    void finishRowReorder();
    return;
  }
  if (!draggingSelection) return;
  draggingSelection = false;
  dragSelectionMode = "cell";
  finishSmartSelectionGesture();
});

canvas.addEventListener("mouseleave", () => {
  if (resizingColumn >= 0 || draggingFillHandle) return;
  clearURLHover();
  clearResizeHover();
  clearFillHandleHover();
});

canvas.addEventListener("dblclick", (event) => {
  const rect = canvas.getBoundingClientRect();
  const x = event.clientX - rect.left;
  const y = event.clientY - rect.top;
  const resizeCol = headerResizeColumnAt(x, y);
  if (resizeCol >= 0) {
    event.preventDefault();
    autoFitVisibleColumn(resizeCol);
    return;
  }
  if (y < headerHeight || x < rowNumberWidth) return;
  if (largeRead?.state === "ready" && largeRead.editVersion) {
    document.querySelector("#editLargeCopy").click();
    return;
  }
  openEditor();
});

window.addEventListener("copy", (event) => {
  if (!documentId || isTypingTarget(event.target) || !defaultShortcutActive("edit.copy")) return;
  event.preventDefault();
  if (largeRead) {
    void copySelection("tsv");
    return;
  }
  const matrix = includeHeadersInSelection
    ? [selectedHeaders(), ...selectedMatrix()]
    : selectedMatrix();
  const text = formatMatrix(matrix, "tsv");
  event.clipboardData.setData("text/plain", text);
  window.__opencsvLastCopiedText = text;
  document.body.dataset.copyPreview = text.slice(0, 500);
  const headerLabel = includeHeadersInSelection ? localizedCopyStatus("withHeaders") : "";
  status.textContent = localizedCopyStatus("copiedSelection", {
    cells: localizedCopyCellUnit(selectionCellCount()),
    headers: headerLabel,
    format: copyFormatLabel("tsv"),
  });
});

window.addEventListener("paste", (event) => {
  if (!documentId || isTypingTarget(event.target) || !defaultShortcutActive("edit.paste")) return;
  const html = event.clipboardData.getData("text/html");
  if (html && pasteHTMLTable(html)) {
    event.preventDefault();
    return;
  }
  const text = event.clipboardData.getData("text/plain");
  if (!text) return;
  event.preventDefault();
  pasteText(text);
});

window.addEventListener("keydown", (event) => {
  if (event.defaultPrevented) return;
  if (handleShortcutEditorKeydown(event)) return;
  if (shortcutEditorOpen) return;
  if (linkConfirmDialog && !linkConfirmDialog.hidden) {
    if (event.key === "Escape") {
      event.preventDefault();
      cancelCustomLinkConfirmDialog();
    }
    return;
  }
  if (handleGlobalShortcut(event)) return;
  if (event.target instanceof HTMLElement && event.target.closest("button, summary, dialog, .grid-scrollbar")) return;
  if (conditionBuilderOpen) return;
  if (paletteOpen) return;
  if (editing) return;
  if (isTypingTarget(event.target)) return;
  if (shouldStartCellTextEdit(event)) {
    event.preventDefault();
    openEditor(event.key, { source: "keydown" });
    return;
  }
  if (event.key === "Enter") {
    event.preventDefault();
    openEditor();
    return;
  }
  if (columns.length === 0) return;
  let moved = false;
  if (event.key === "ArrowDown") selected.row = Math.min(totalRows - 1, selected.row + 1);
  if (event.key === "ArrowUp") selected.row = Math.max(0, selected.row - 1);
  if (event.key === "ArrowRight") selected.col = Math.min(columns.length - 1, selected.col + 1);
  if (event.key === "ArrowLeft") selected.col = Math.max(0, selected.col - 1);
  moved = ["ArrowDown", "ArrowUp", "ArrowRight", "ArrowLeft"].includes(event.key);
  if (moved) {
    event.preventDefault();
    if (!event.shiftKey) {
      selectionAnchor = { ...selected };
    }
    draw();
  }
});

window.addEventListener("keyup", (event) => {
  if (event.key === "Meta" || event.key === "Control") {
    clearURLHover();
  }
});

function handleGlobalShortcut(event) {
  const primary = event.metaKey || event.ctrlKey;
  const key = event.key.toLowerCase();
  if (runCustomShortcut(event)) return true;
  if (event.altKey && key === "f5") {
    event.preventDefault();
    return navigateDiff(event.shiftKey ? -1 : 1);
  }
  if (event.shiftKey && event.altKey && key === "h" && defaultShortcutActive("selection.toggleHeaders")) {
    event.preventDefault();
    toggleHeaderInSelection();
    return true;
  }
  if (event.shiftKey && event.altKey && !paletteOpen && !isTypingTarget(event.target)) {
    const arrowCommandIDByKey = {
      arrowup: "row.moveUp",
      arrowdown: "row.moveDown",
      arrowleft: "column.moveLeft",
      arrowright: "column.moveRight",
    };
    const arrowCommandID = arrowCommandIDByKey[key];
    if (arrowCommandID && defaultShortcutActive(arrowCommandID)) {
      event.preventDefault();
      executeCommand(arrowCommandID);
      return true;
    }
  }
  if (event.shiftKey && event.altKey && !paletteOpen && !isTypingTarget(event.target)) {
    const commandIDByKey = {
      d: "table.dedupeRows",
      c: "table.dedupeColumns",
      r: "row.hide",
      x: "column.hide",
      w: "cell.swap",
      j: "cell.joinHorizontal",
      s: "cell.splitHorizontal",
      v: "cell.joinVertical",
      b: "cell.splitVertical",
      f: "cell.fillDown",
      g: "cell.fillRight",
      a: "selection.insertAggregateRow",
      m: "selection.addRange",
      "-": "selection.subtractRange",
      "_": "selection.subtractRange",
      minus: "selection.subtractRange",
      i: "selection.invert",
      t: "text.trim",
      u: "text.uppercase",
      l: "text.lowercase",
    };
    const commandID = commandIDByKey[key];
    if (commandID && defaultShortcutActive(commandID)) {
      event.preventDefault();
      executeCommand(commandID);
      return true;
    }
  }
  if (primary && event.shiftKey && event.key.toLowerCase() === "p" && defaultShortcutActive("command.palette")) {
    event.preventDefault();
    openCommandPalette();
    return true;
  }
  if (event.key === "Escape" && paletteOpen) {
    event.preventDefault();
    closeCommandPalette();
    return true;
  }
  if (event.key === "Escape" && !columnMenu.hidden) {
    event.preventDefault();
    closeColumnMenu();
    return true;
  }
  if (event.key === "Escape" && !gridContextMenu.hidden) {
    event.preventDefault();
    closeGridContextMenu();
    return true;
  }
  if (event.key === "Escape" && conditionBuilderOpen) {
    event.preventDefault();
    closeConditionBuilder("escape");
    return true;
  }
  if (event.key === "Escape" && cellValueDialogOpen) {
    event.preventDefault();
    closeCellValueDialog();
    return true;
  }
  if (event.key === "Escape" && aboutSupportPanel && !aboutSupportPanel.hidden) {
    event.preventDefault();
    closeAboutSupportPanel();
    return true;
  }
  if (event.key === "Escape" && !externalChangePanel.hidden) {
    event.preventDefault();
    closeExternalChangePanel();
    return true;
  }
  if (event.key === "Escape" && dirtyClosePanel && !dirtyClosePanel.hidden) {
    event.preventDefault();
    closeDirtyClosePanel();
    return true;
  }
  if (event.key === "Escape" && transposeConfirmPanel && !transposeConfirmPanel.hidden) {
    event.preventDefault();
    closeTransposeConfirmPanel();
    return true;
  }
  if (event.key === "Escape" && splitConfirmPanel && !splitConfirmPanel.hidden) {
    event.preventDefault();
    closeSplitOverwriteConfirmPanel();
    return true;
  }
  if (event.key === "Escape" && smartSelectionRanges.length > 0) {
    event.preventDefault();
    clearSmartSelectionRanges();
    return true;
  }
  if (event.key === "Escape" && selectionCellCount() > 1) {
    event.preventDefault();
    selectionAnchor = { ...selected };
    draw();
    return true;
  }
  if (!primary || paletteOpen) return false;
  if (key === "," && defaultShortcutActive("settings.keyboardShortcuts")) {
    event.preventDefault();
    openKeyboardShortcuts();
    return true;
  }
  if (key === "enter" && event.target === cellValueInput) {
    event.preventDefault();
    applyCellValue();
    return true;
  }
  if (key === "z" && defaultShortcutActive(event.shiftKey ? "edit.redo" : "edit.undo")) {
    event.preventDefault();
    if (event.shiftKey) {
      redoCurrentDocument();
    } else {
      undoCurrentDocument();
    }
    return true;
  }
  if (key === "o" && defaultShortcutActive("file.open")) {
    event.preventDefault();
    workbench.openFileDialog();
    return true;
  }
  if (key === "s" && event.shiftKey && defaultShortcutActive("file.saveAs")) {
    event.preventDefault();
    openSaveAsDialog();
    return true;
  }
  if (key === "s" && defaultShortcutActive("file.save")) {
    event.preventDefault();
    saveCurrentDocument();
    return true;
  }
  if (key === "w" && !event.shiftKey && defaultShortcutActive("file.closeTab")) {
    event.preventDefault();
    executeCommand("file.closeTab");
    return true;
  }
  if (event.key === "F4" && event.ctrlKey && !event.metaKey && defaultShortcutActive("file.closeTab")) {
    event.preventDefault();
    executeCommand("file.closeTab");
    return true;
  }
  if (key === "f" && event.shiftKey && defaultShortcutActive("view.filter")) {
    event.preventDefault();
    workbench.showFind();
    commandInput.focus();
    commandInput.select();
    return true;
  }
  if (key === "f" && !event.shiftKey && defaultShortcutActive("edit.find")) {
    event.preventDefault();
    focusFindInput({ target: event.target });
    return true;
  }
  return false;
}

function isTypingTarget(target) {
  if (!(target instanceof HTMLElement)) return false;
  const tagName = target.tagName.toLowerCase();
  return tagName === "input" || tagName === "textarea" || target.isContentEditable;
}

function shouldStartCellTextEdit(event) {
  if (!documentId || viewMode !== "grid" || columns.length === 0) return false;
  if (event.defaultPrevented || event.isComposing || event.key === "Process" || event.key === "Dead") return false;
  if (event.metaKey || event.ctrlKey || event.altKey) return false;
  if (event.key.length !== 1) return false;
  return document.activeElement === canvas || document.activeElement === document.body;
}

window.addEventListener("compositionstart", (event) => {
  if (editing || isTypingTarget(event.target)) return;
  if (!documentId || viewMode !== "grid" || columns.length === 0) return;
  if (document.activeElement !== canvas && document.activeElement !== document.body) return;
  openEditor("", { source: "composition", composition: true });
});

editor.addEventListener("keydown", (event) => {
  if (event.isComposing || editorCompositionActive) return;
  if (event.key === "Enter") {
    event.preventDefault();
    if (event.shiftKey || event.altKey) {
      insertEditorLineBreak();
      return;
    }
    commitEditor();
  }
  if (event.key === "Escape") {
    event.preventDefault();
    editing = false;
    editorCompositionActive = false;
    editor.style.display = "none";
    canvas.focus();
  }
});

editor.addEventListener("compositionstart", () => {
  editorCompositionActive = true;
  document.body.dataset.imeEditActive = "true";
});

editor.addEventListener("compositionend", () => {
  editorCompositionActive = false;
  document.body.dataset.imeEditActive = "false";
});

openForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  await openPathInputOrPicker();
});

pathInput.addEventListener("keydown", async (event) => {
  if (event.key !== "Enter") return;
  event.preventDefault();
  await openPathInputOrPicker();
});

async function openPathInputOrPicker() {
  const encodingName = workbench.openEncodingName();
  const numberFormatRegion = workbench.openWorkbookRegion();
  if (workbookReopenTarget) {
    if (workbookRegionBusy || largeReadControl) return;
    const target = workbookReopenTarget;
    if (target.id !== documentId || target.generation !== largeRead?.generation || target.activation !== documentActivationVersion || dirty) {
      workbench.closeOpen();
      return;
    }
    workbookRegionBusy = true;
    syncWorkbookSheetControls();
    try {
      if (largeRead) {
        const reopened = await controlLargeRead("workbook-region", { numberFormatRegion });
        if (target !== workbookReopenTarget) return;
        if (!reopened) throw new Error(largeReadNote);
      } else {
        const response = await fetch("/api/index-workbook-region", { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ documentId: target.id, numberFormatRegion }) });
        const payload = await response.json();
        if (target.id !== documentId || target.activation !== documentActivationVersion) return;
        if (!response.ok) throw new Error(payload.error || "workbook reopen failed");
        // Edits made after dismissing the dialog may be newer than this reply.
        await switchOpenFileTab(target.id);
      }
      if (target === workbookReopenTarget) workbench.closeOpen();
    } catch (error) {
      if (target === workbookReopenTarget) workbench.showOpenError(error.message);
    } finally {
      workbookRegionBusy = false;
      syncWorkbookSheetControls();
    }
    return;
  }
  if (encodingReopenTarget) {
    if (largeReadControl) return;
    const target = encodingReopenTarget;
    if (target.id !== documentId || target.generation !== largeRead?.generation || target.activation !== documentActivationVersion) {
      workbench.closeOpen();
      return;
    }
    const reopened = await controlLargeRead("encoding", { encodingName });
    if (encodingReopenTarget !== target) return;
    if (reopened) workbench.closeOpen();
    else workbench.showOpenError(largeReadNote);
    return;
  }
  const path = pathInput.value.trim();
  if (!path) {
    fileInput.click();
    return;
  }
  try {
    if (pendingOpenFile && pendingOpenFile.name === path) await uploadAndOpen(pendingOpenFile, encodingName, numberFormatRegion);
    else await openPath(path, { formatOverride: {
      ...(encodingName === "auto" ? {} : { encodingName }),
      ...(numberFormatRegion === "raw" ? {} : { numberFormatRegion }),
    } });
    workbench.closeOpen();
    canvas.focus();
  } catch (error) {
    status.textContent = tf("file.status.openFailed", { message: error.message });
    workbench.showOpenError(status.textContent);
  }
}

async function openInitialURLTarget() {
  const params = new URLSearchParams(window.location.search);
  applyLaunchParams(params);
  const diffLeft = params.get("diffLeft");
  const diffRight = params.get("diffRight");
  const diffText = params.get("diffRightText");
  if (diffLeft || diffRight || diffText) {
    leftDiffPath.value = diffLeft ?? "";
    rightDiffPath.value = diffRight ?? "";
    diffRightText.value = diffText ?? "";
    diffRightText.dataset.source = "";
    setDiffRightTextMode(diffText != null);
    diffIgnoreCase.checked = truthyParam(params.get("diffIgnoreCase"));
    diffIgnoreWhitespace.checked = truthyParam(params.get("diffIgnoreWhitespace"));
    diffMatchHeaders.checked = truthyParam(params.get("diffMatchHeaders"));
    diffKeyColumn.value = params.get("diffKeyColumn") ?? "";
    diffIgnoredColumns.value = params.get("diffIgnoredColumns") ?? "";
    openDiffPanel();
    if (truthyParam(params.get("diffRun")) && diffLeft && (diffRight || diffText)) {
      await runDiffCompare();
      const diffGoto = params.get("diffGoto");
      if (diffGoto) applyDiffURLGoto(params.get("diffGotoSide") || params.get("diffSide"), parseURLLocation(diffGoto));
    }
    return;
  }
  const openPaths = params.getAll("open").filter(Boolean);
  if (!openPaths.length) return;
  const formatOverride = formatOverrideFromParams(params);
  const globalLocation = locationFromParams(params);
  const openSources = params.getAll("openSource");
  const openNames = params.getAll("openName");
  const openGotos = params.getAll("openGoto");
  const openEntries = openPaths.map((path, index) => {
    const source = String(openSources[index] || (openPaths.length === 1 ? params.get("source") : "") || "").toLowerCase();
    const stdinSource = source === "stdin" || (openPaths.length === 1 && truthyParam(params.get("stdin")));
    const goto = openGotos[index] ? parseURLLocation(openGotos[index]) : (index === openPaths.length - 1 ? globalLocation : null);
    return {
      path,
      stdinSource,
      displayName: stdinSource ? (openNames[index] || "stdin") : (openNames[index] || ""),
      location: goto,
    };
  });
  try {
    for (const entry of openEntries) {
      pathInput.value = entry.stdinSource ? "stdin" : entry.path;
      await openPath(entry.path, {
        formatOverride,
        location: entry.location,
        displayName: entry.displayName || undefined,
        remember: !entry.stdinSource,
        sourceKind: entry.stdinSource ? "stdin" : "",
      });
    }
    if (openEntries.length > 1) {
      const active = openEntries[openEntries.length - 1];
      document.body.dataset.multiOpenCount = String(openEntries.length);
      document.body.dataset.multiOpenActive = active.stdinSource ? "stdin" : active.path;
      document.body.dataset.multiOpenFiles = openEntries.map((entry) => entry.stdinSource ? "stdin" : entry.path).join("|");
      status.textContent = tf("file.status.openedMultiple", {
        count: formatCount(openEntries.length),
        name: active.stdinSource ? t("file.status.stdin") : fileNameFromPath(active.path),
      });
    } else {
      delete document.body.dataset.multiOpenCount;
      delete document.body.dataset.multiOpenActive;
      delete document.body.dataset.multiOpenFiles;
    }
    if (openEntries.some((entry) => entry.stdinSource)) {
      document.body.dataset.stdinUrlBoot = "1";
    } else {
      delete document.body.dataset.stdinUrlBoot;
    }
    const sqlQuery = params.get("sql");
    if (sqlQuery != null) {
      sqlInput.value = sqlQuery;
      setViewMode("sql");
      if (truthyParam(params.get("sqlRun"))) {
        await runSQLQuery();
      }
    } else {
      const findQuery = params.get("find");
      if (findQuery != null) {
        commandInput.value = findQuery;
        invalidateFindState();
        document.body.dataset.findUrlBoot = truthyParam(params.get("findRun")) ? "run" : "loaded";
        if (truthyParam(params.get("findRun"))) {
          await findCurrentQuery();
        }
      }
      const filterQuery = params.get("filter");
      if (filterQuery != null) {
        commandInput.value = filterQuery;
        invalidateFindState();
        document.body.dataset.filterUrlBoot = truthyParam(params.get("filterRun")) ? "run" : "loaded";
        if (truthyParam(params.get("filterRun"))) {
          await filterCurrentQuery();
        }
      }
      const profileSchemaParam = params.get("profileSchema");
      if (profileSchemaParam != null) {
        profileSchemaText = profileSchemaParam;
        profileSchemaVisible = true;
        const profileSchemaNameParam = params.get("profileSchemaName");
        if (profileSchemaNameParam != null) profileSchemaNameInput.value = profileSchemaNameParam;
        if (truthyParam(params.get("profileSchemaSave"))) {
          const saved = saveNamedProfileSchema(profileSchemaNameParam || "URL Profile Schema", profileSchemaText);
          localStorage.setItem(profileSchemaStorageKey, saved.schemaText);
          profileSchemaText = saved.schemaText;
          document.body.dataset.profileSchemaUrlSave = saved.name;
        }
        syncProfileSchemaControls();
      }
      if (profileSchemaParam != null || truthyParam(params.get("profileRun"))) {
        await openProfilePanel();
      }
    }
  } catch (error) {
    status.textContent = tf("file.status.openFailed", { message: error.message });
  }
}

function truthyParam(value) {
  return value === "1" || value === "true" || value === "yes";
}

function applyLaunchParams(params) {
  const newWindow = truthyParam(params.get("newWindow") ?? params.get("new-window"));
  const reuseWindow = truthyParam(params.get("reuseWindow") ?? params.get("reuse-window"));
  const wait = truthyParam(params.get("wait"));
  const flags = [];
  if (newWindow) flags.push("newWindow");
  if (reuseWindow) flags.push("reuseWindow");
  if (wait) flags.push("wait");
  document.body.dataset.launchFlags = flags.join(",");
  document.body.dataset.launchNewWindow = String(newWindow);
  document.body.dataset.launchReuseWindow = String(reuseWindow);
  document.body.dataset.launchWait = String(wait);
}

function formatOverrideFromParams(params) {
  const firstParam = (...names) => {
    for (const name of names) {
      const value = params.get(name);
      if (value) return value;
    }
    for (const [key, value] of params.entries()) {
      if (value && names.some((name) => key.toLowerCase() === name.toLowerCase())) return value;
    }
    return "";
  };
  const override = {};
  const delimiter = firstParam("delimiter", "d");
  if (delimiter) {
    const normalized = normalizeDelimiterOverride(delimiter);
    override.delimiter = normalized.delimiter;
    override.delimiterName = normalized.delimiterName;
  }
  const quoteChar = firstParam("quote", "q");
  if (quoteChar) override.quoteChar = quoteChar;
  const quoteMode = firstParam("quotemode", "quote-mode", "quoteMode", "quote_mode", "qm");
  if (quoteMode) override.quoteMode = quoteMode;
  const quoteEscape = firstParam("quote-escape", "quoteEscape", "quote_escape", "qe");
  if (quoteEscape) override.quoteEscape = normalizeQuoteEscapeValue(quoteEscape);
  const encodingName = firstParam("encoding", "e");
  if (encodingName) override.encodingName = encodingName;
  const lineEnding = firstParam("lineending", "line-ending", "lineEnding", "line_ending", "newline", "eol", "le");
  if (lineEnding) override.lineEnding = normalizeLineEndingName(lineEnding);
  const headerRows = firstParam("headerrows", "header-rows", "headerRows");
  if (headerRows) {
    const rows = Number.parseInt(headerRows, 10);
    if (Number.isFinite(rows) && rows >= 0) override.hasHeader = rows > 0;
  }
  const headerColumns = firstParam("headercolumns", "header-columns", "headerColumns", "header_cols");
  if (headerColumns) {
    const cols = Number.parseInt(headerColumns, 10);
    if (Number.isFinite(cols) && cols >= 0) override.headerColumns = cols;
  }
  const header = firstParam("header");
  if (header) override.hasHeader = truthyParam(header);
  const noHeader = firstParam("noheader", "no-header", "noHeader");
  if (noHeader && truthyParam(noHeader)) override.hasHeader = false;
  const sheetName = firstParam("sheet", "sheetName", "worksheet", "xlsx-sheet");
  if (sheetName) override.sheetName = sheetName;
  const sheetIndex = firstParam("sheet-index", "sheetIndex", "worksheetIndex", "xlsx-sheet-index");
  if (sheetIndex) {
    const index = Number.parseInt(sheetIndex, 10);
    if (Number.isFinite(index) && index > 0) override.sheetIndex = index;
  }
  return override;
}

function locationFromParams(params) {
  const raw = params.get("goto") || params.get("location") || params.get("range");
  if (raw) return parseURLLocation(raw);
  const startRow = params.get("row");
  if (!startRow) return null;
  const endRow = params.get("endRow") || params.get("end-row") || startRow;
  const startCol = params.get("col") || params.get("column") || 1;
  return {
    startRow,
    startCol,
    endRow,
    endCol:
      params.get("endCol") ||
      params.get("end-column") ||
      params.get("endColumn") ||
      (endRow !== startRow && !params.get("col") && !params.get("column") ? "last" : startCol),
  };
}

function parseURLLocation(raw) {
  const value = String(raw).trim();
  let match = value.match(/^([0-9]+):([0-9]+)-([0-9]+):([0-9]+)$/);
  if (match) return orderedURLLocation(match[1], match[2], match[3], match[4]);
  match = value.match(/^([0-9]+)-([0-9]+)$/);
  if (match) return orderedURLLocation(match[1], 1, match[2], "last");
  match = value.match(/^([0-9]+):([0-9]+)$/);
  if (match) return { startRow: match[1], startCol: match[2] };
  match = value.match(/^([0-9]+)$/);
  if (match) return { startRow: match[1], startCol: 1 };
  return null;
}

function orderedURLLocation(startRow, startCol, endRow, endCol) {
  const rowStart = Number.parseInt(String(startRow), 10);
  const rowEnd = Number.parseInt(String(endRow), 10);
  const colStart = Number.parseInt(String(startCol), 10);
  const colEnd = endCol === "last" ? "last" : Number.parseInt(String(endCol), 10);
  const orderedStartRow = Number.isFinite(rowStart) && Number.isFinite(rowEnd) ? Math.min(rowStart, rowEnd) : startRow;
  const orderedEndRow = Number.isFinite(rowStart) && Number.isFinite(rowEnd) ? Math.max(rowStart, rowEnd) : endRow;
  const orderedStartCol = Number.isFinite(colStart) && Number.isFinite(colEnd) ? Math.min(colStart, colEnd) : startCol;
  const orderedEndCol = Number.isFinite(colStart) && Number.isFinite(colEnd) ? Math.max(colStart, colEnd) : endCol;
  return {
    startRow: String(orderedStartRow),
    startCol: String(orderedStartCol),
    endRow: String(orderedEndRow),
    endCol: orderedEndCol === "last" ? "last" : String(orderedEndCol),
  };
}

function normalizeDelimiterOverride(value) {
  const raw = String(value);
  switch (raw.toLowerCase()) {
    case "comma":
      return { delimiter: ",", delimiterName: "comma" };
    case "tab":
    case "\\t":
      return { delimiter: "\t", delimiterName: "tab" };
    case "semicolon":
      return { delimiter: ";", delimiterName: "semicolon" };
    case "pipe":
      return { delimiter: "|", delimiterName: "pipe" };
    case "space":
      return { delimiter: " ", delimiterName: "space" };
    default:
      return { delimiter: raw, delimiterName: raw };
  }
}

openButton.addEventListener("click", openPathInputOrPicker);
fileList.addEventListener("scroll", syncOpenFileTabOverflowState, { passive: true });

fileInput.addEventListener("change", async () => {
  const file = fileInput.files?.[0];
  if (!file) return;
  pendingOpenFile = file;
  pathInput.value = file.name;
  try {
    await uploadAndOpen(file, workbench.openEncodingName(), workbench.openWorkbookRegion());
    workbench.closeOpen();
    canvas.focus();
  } catch (error) {
    status.textContent = tf("file.status.openFailed", { message: error.message });
    workbench.showOpenError(status.textContent);
  } finally {
    fileInput.value = "";
  }
});

largeEncodingButton.addEventListener("click", () => {
  if (!largeRead || metadata?.workbook || largeReadControl) return;
  workbench.openFileDialog({ reopen: true, path: metadata.path || activeFileEntry?.name || "",
    encodingName: encodingValue() === "utf-8-bom" ? "utf-8" : metadata.encoding.name });
});

saveButton.addEventListener("click", saveCurrentDocument);
saveAsButton.addEventListener("click", openSaveAsDialog);
restoreBackupButton.addEventListener("click", openRestoreBackupPanel);
splitEditorButton.addEventListener("click", () => executeCommand("workbench.splitEditor"));
splitOrientationButton.addEventListener("click", () => executeCommand("workbench.toggleSplitOrientation"));
focusEditorGroupButton.addEventListener("click", () => executeCommand("workbench.focusNextGroup"));
moveEditorTabButton.addEventListener("click", () => executeCommand("workbench.moveTabToOtherGroup"));
closeSplitEditorButton.addEventListener("click", () => executeCommand("workbench.closeSplitEditor"));
primaryEditorGroup.addEventListener("focus", () => {
  void focusEditorGroup("primary");
});
secondaryEditorGroup.addEventListener("focus", () => {
  if (!editorGroupsSplit) return;
  void focusEditorGroup("secondary");
});
focusSecondaryGroupButton.addEventListener("click", () => {
  void focusEditorGroup("secondary");
});
closeSecondaryGroupButton.addEventListener("click", closeSplitEditorGroup);
for (const tab of [primaryEditorTab, secondaryEditorTab]) {
  tab.addEventListener("click", () => {
    void focusEditorGroup(tab === secondaryEditorTab ? "secondary" : "primary");
  });
  tab.addEventListener("mousedown", editorTabPointerDown);
  tab.addEventListener("dragstart", editorTabDragStart);
  tab.addEventListener("dragend", editorTabDragEnd);
  tab.addEventListener("contextmenu", openEditorTabContextMenu);
}
document.addEventListener("mousemove", editorTabPointerMove);
document.addEventListener("mouseup", editorTabPointerUp);
for (const group of [primaryEditorGroup, secondaryEditorGroup]) {
  group.addEventListener("dragover", editorGroupDragOver);
  group.addEventListener("dragleave", editorGroupDragLeave);
  group.addEventListener("drop", editorGroupDrop);
}
exportButton.addEventListener("click", () => exportCurrentView(exportFormatSelect?.value || "csv"));
exportXlsxButton.addEventListener("click", () => exportCurrentView("xlsx"));
readOnlyButton.addEventListener("click", toggleReadOnly);
cancelIndexButton.addEventListener("click", () => void controlLargeRead("cancel"));
retryIndexButton.addEventListener("click", () => void controlLargeRead("retry"));
largeReadGoButton.addEventListener("click", () => void goToLargeReadRow());
cancelLargeViewButton.addEventListener("click", () => void largeViews.cancel(documentId));
largeReadRowInput.addEventListener("keydown", event => {
  if (event.key === "Enter") { event.preventDefault(); void goToLargeReadRow(); }
});
gridTabButton.addEventListener("click", () => setViewMode("grid"));
sqlTabButton.addEventListener("click", () => {
  if (!sqlTabButton.disabled) setViewMode("sql");
});
profileTabButton.addEventListener("click", openProfilePanel);
runProfileButton.addEventListener("click", () => executeCommand("profile.run"));
cancelProfileButton.addEventListener("click", () => executeCommand("profile.cancel"));
toggleProfileSchemaButton.addEventListener("click", () => executeCommand("profile.toggleSchema"));
profileSchemaInput.addEventListener("input", updateProfileSchemaDraft);
saveProfileSchemaButton.addEventListener("click", () => executeCommand("profile.saveSchema"));
resetProfileSchemaButton.addEventListener("click", () => executeCommand("profile.resetSchema"));
savedProfileSchemaSelect.addEventListener("change", () => syncSavedProfileSchemaControls());
applyProfileSchemaButton.addEventListener("click", () => executeCommand("profile.applySavedSchema"));
deleteProfileSchemaButton.addEventListener("click", () => executeCommand("profile.deleteSavedSchema"));
exportProfileSchemasButton.addEventListener("click", () => executeCommand("profile.exportSchemas"));
showImportProfileSchemasButton.addEventListener("click", () => executeCommand("profile.importSchemas"));
profileSchemaImportText.addEventListener("input", () => syncSavedProfileSchemaControls());
applyProfileSchemaImportButton.addEventListener("click", () => executeCommand("profile.applySchemaImport"));
cancelProfileSchemaImportButton.addEventListener("click", () => executeCommand("profile.cancelSchemaImport"));
saveProfileRuleButton.addEventListener("click", () => executeCommand("profile.saveRule"));
clearProfileRuleButton.addEventListener("click", () => executeCommand("profile.clearRule"));
settingsTabButton.addEventListener("click", openSettingsPanel);
shortcutsTabButton.addEventListener("click", () => executeCommand("settings.keyboardShortcuts"));
closeAboutSupportButton.addEventListener("click", closeAboutSupportPanel);
aboutOpenSettingsButton.addEventListener("click", () => {
  closeAboutSupportPanel();
  openSettingsPanel();
});
aboutKeyboardShortcutsButton.addEventListener("click", () => {
  closeAboutSupportPanel();
  openKeyboardShortcuts();
});
aboutCheckUpdatesButton.addEventListener("click", runAboutSupportUpdateCheck);
paletteButton.addEventListener("click", openCommandPalette);
copyFormatButton.addEventListener("click", () => executeCommand("edit.copySelectedFormat"));
copyFormatSelect.addEventListener("change", () => {
  document.body.dataset.copyFormat = `${copyFormatSelect.value}:${copyHeadersToggle.checked ? "headers" : "body"}`;
});
copyHeadersToggle.addEventListener("change", () => {
  setHeaderInSelection(copyHeadersToggle.checked);
  draw();
});
aggregateStatusButton.addEventListener("click", async (event) => {
  if (event.metaKey || event.ctrlKey) {
    await copyActiveAggregate();
    return;
  }
  cycleAggregateMetric();
});
headerStatus.addEventListener("click", () => executeCommand("table.toggleHeaderRow"));
workbookSheetSelect?.addEventListener("change", () => switchWorkbookSheet());
workbookTabs.addEventListener("keydown", event => {
  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
  const buttons = [...workbookTabs.querySelectorAll('button:not(:disabled)')];
  if (!buttons.length) return;
  event.preventDefault();
  const index = buttons.indexOf(document.activeElement);
  const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : (index + (event.key === "ArrowRight" ? 1 : -1) + buttons.length) % buttons.length;
  buttons.forEach((button, i) => { button.tabIndex = i === next ? 0 : -1; });
  buttons[next].focus();
});
mergeMatchingSheetsCheckbox.addEventListener("change", () => {
  mergeMatchingSheets = mergeMatchingSheetsCheckbox.checked;
  localStorage.setItem(mergeSheetsStorageKey, String(mergeMatchingSheets));
  renderSettingsPanel();
});
externalStatus.addEventListener("click", openExternalChangePanel);
saveFormatPresetButton.addEventListener("click", () => executeCommand("format.savePreset"));
applyFormatPresetButton.addEventListener("click", () => executeCommand("format.applyPreset"));
formatPresetSelect.addEventListener("change", () => updateCommandState());
formatRuleInput.addEventListener("keydown", (event) => {
  if (event.key !== "Enter") return;
  event.preventDefault();
  executeCommand("format.saveRule");
});
saveFormatRuleButton.addEventListener("click", () => executeCommand("format.saveRule"));
settingsSearch.addEventListener("input", renderSettingsPanel);
resetFormatPresetsButton.addEventListener("click", resetFormatPresets);
localeSelect.addEventListener("change", updateLocaleFromSettings);
resetLocaleButton.addEventListener("click", resetLocalePreference);
exportSavedViewsButton.addEventListener("click", () => executeCommand("view.exportSavedSets"));
showImportSavedViewsButton.addEventListener("click", () => executeCommand("view.importSavedSets"));
savedViewImportText.addEventListener("input", syncSavedViewImportControls);
applySavedViewImportButton.addEventListener("click", applySavedViewImport);
cancelSavedViewImportButton.addEventListener("click", cancelSavedViewImport);
exportFormatPresetsButton.addEventListener("click", () => executeCommand("format.exportPresets"));
showImportFormatPresetsButton.addEventListener("click", () => executeCommand("format.importPresets"));
formatPresetImportText.addEventListener("input", syncFormatPresetImportControls);
applyFormatPresetImportButton.addEventListener("click", applyFormatPresetImport);
cancelFormatPresetImportButton.addEventListener("click", cancelFormatPresetImport);
themePreferenceSelect.addEventListener("change", updateThemeFromSettings);
resetThemePreferenceButton.addEventListener("click", resetThemePreference);
autoRefreshModeSelect.addEventListener("change", updateAutoRefreshModeFromSettings);
resetAutoRefreshButton.addEventListener("click", resetAutoRefreshMode);
updateCheckModeSelect.addEventListener("change", updateUpdateCheckModeFromSettings);
checkForUpdatesButton.addEventListener("click", () => executeCommand("settings.checkForUpdates"));
resetUpdateChecksButton.addEventListener("click", resetUpdateCheckMode);
filterHistoryLimitSelect.addEventListener("change", updateFilterHistoryLimitFromSettings);
clearRecentFiltersButton.addEventListener("click", clearRecentFilters);
resetSavedViewsButton.addEventListener("click", resetSavedViewsSettings);
applyCustomLinkProtocolsButton.addEventListener("click", updateCustomLinkProtocolsFromSettings);
resetCustomLinkProtocolsButton.addEventListener("click", resetCustomLinkProtocols);
gridFontSelect.addEventListener("change", updateEditorAppearanceFromControls);
gridFontSizeInput.addEventListener("change", updateEditorAppearanceFromControls);
gridFontSizeInput.addEventListener("input", updateEditorAppearanceFromControls);
gridRowHeightSelect.addEventListener("change", updateEditorAppearanceFromControls);
textEditorFontSelect.addEventListener("change", updateEditorAppearanceFromControls);
textEditorFontSizeInput.addEventListener("change", updateEditorAppearanceFromControls);
textEditorFontSizeInput.addEventListener("input", updateEditorAppearanceFromControls);
resetEditorAppearanceButton.addEventListener("click", resetEditorAppearance);
applyDelimiterButton.addEventListener("click", () => executeCommand("format.applyDelimiter"));
delimiterSelect.addEventListener("change", () => {
  delimiterDraftDirty = true;
  if (delimiterSelect.value !== "custom") delimiterCustomInput.value = "";
  syncDelimiterControls();
});
delimiterCustomInput.addEventListener("input", () => {
  delimiterDraftDirty = true;
  delimiterSelect.value = "custom";
  syncDelimiterControls();
});
applyEncodingButton.addEventListener("click", () => executeCommand("format.applyEncoding"));
encodingSelect.addEventListener("change", () => {
  encodingDraftDirty = true;
  document.body.dataset.encodingDraft = encodingSelect.value;
});
applyQuotePolicyButton.addEventListener("click", () => executeCommand("format.applyQuotePolicy"));
applyLineEndingButton.addEventListener("click", () => executeCommand("format.applyLineEnding"));
lineEndingSelect.addEventListener("change", () => {
  lineEndingDraftDirty = true;
  document.body.dataset.lineEndingDraft = normalizeLineEndingName(lineEndingSelect.value);
});
exportQuoteRulesButton.addEventListener("click", () => executeCommand("format.exportQuoteRules"));
showImportQuoteRulesButton.addEventListener("click", () => executeCommand("format.importQuoteRules"));
resetQuotePolicyButton.addEventListener("click", resetQuotePolicySettings);
quoteRulesImportText.addEventListener("input", syncQuoteRulesImportControls);
applyQuoteRulesImportButton.addEventListener("click", applyQuoteRulesImport);
cancelQuoteRulesImportButton.addEventListener("click", cancelQuoteRulesImport);
toggleCellQuoteButton.addEventListener("click", () => executeCommand("format.toggleCellQuote"));
showHiddenColumnsButton.addEventListener("click", () => executeCommand("column.showAll"));
quoteHeaderRuleToggle.addEventListener("change", () => toggleQuoteRule("header", quoteHeaderRuleToggle.checked));
quoteBodyRuleToggle.addEventListener("change", () => toggleQuoteRule("body", quoteBodyRuleToggle.checked));
quoteColumnRuleToggle.addEventListener("change", () => toggleQuoteRule("column", quoteColumnRuleToggle.checked));
addQuoteCellRuleButton.addEventListener("click", () => applyActiveCellQuoteRule("quote"));
addNoQuoteCellRuleButton.addEventListener("click", () => applyActiveCellQuoteRule("no-quote"));
clearCellQuoteRuleButton.addEventListener("click", () => applyActiveCellQuoteRule("clear"));
quoteSelectionRuleButton.addEventListener("click", () => setSelectedCellQuoteOverrides("quote"));
noQuoteSelectionRuleButton.addEventListener("click", () => setSelectedCellQuoteOverrides("no-quote"));
clearSelectionQuoteRuleButton.addEventListener("click", () => setSelectedCellQuoteOverrides("clear"));
applyQuoteColumnRuleButton.addEventListener("click", applyColumnQuoteRule);
applyQuoteColumnPatternRuleButton.addEventListener("click", applyColumnPatternQuoteRule);
previewQuoteValuePatternRuleButton.addEventListener("click", () => applyValuePatternQuoteRule(true));
applyQuoteValuePatternRuleButton.addEventListener("click", () => applyValuePatternQuoteRule(false));
applyQuoteRowRangeRuleButton.addEventListener("click", applyRowRangeQuoteRule);
applyQuoteCoordinateRuleButton.addEventListener("click", applyCoordinateQuoteRule);
quoteModeSelect.addEventListener("change", () => {
  quotePolicyDraftDirty = true;
  settingsQuoteSummary.textContent = selectedQuotePolicySummary();
});
quoteCharSelect.addEventListener("change", () => {
  quotePolicyDraftDirty = true;
  settingsQuoteSummary.textContent = selectedQuotePolicySummary();
});
quoteEscapeSelect.addEventListener("change", () => {
  quotePolicyDraftDirty = true;
  settingsQuoteSummary.textContent = selectedQuotePolicySummary();
});
runSqlButton.addEventListener("click", runSQLQuery);
cancelSqlButton.addEventListener("click", cancelSQLRequest);
sqlResultFormatSelect?.addEventListener("change", syncSQLResultActions);
openSqlResultButton.addEventListener("click", openSQLResultAsDocument);
copySqlResultButton.addEventListener("click", copyCurrentSQLResult);
exportSqlResultButton.addEventListener("click", exportCurrentSQLResult);
clearSqlHistoryButton.addEventListener("click", clearSQLHistory);
sqlResult.addEventListener("click", (event) => {
  const cell = sqlResultCellFromEvent(event);
  if (!cell) return;
  selectSQLResultCell(cell.row, cell.col, event.shiftKey);
});
sqlResult.addEventListener("contextmenu", (event) => {
  const cell = sqlResultCellFromEvent(event);
  if (!cell) return;
  event.preventDefault();
  closeColumnMenu();
  renderSQLResultContextMenu(cell, event.clientX, event.clientY);
});
sqlResult.addEventListener("keydown", async (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "c") {
    event.preventDefault();
    await copyCurrentSQLResult();
    return;
  }
  if (event.key === "Escape") {
    event.preventDefault();
    clearSQLResultSelection();
    status.textContent = t("sql.status.selectionCleared");
    return;
  }
  if (event.key !== "Enter" && event.key !== " ") return;
  const cell = sqlResultCellFromEvent(event);
  if (!cell) return;
  event.preventDefault();
  selectSQLResultCell(cell.row, cell.col, event.shiftKey);
});
diffButton.addEventListener("click", openDiffPanel);
runDiffButton.addEventListener("click", runDiffCompare);
diffPrevButton.addEventListener("click", () => navigateDiff(-1));
diffNextButton.addEventListener("click", () => navigateDiff(1));
diffStatusFilter.addEventListener("change", applyDiffResultFilters);
diffSearchInput.addEventListener("input", applyDiffResultFilters);
diffSortSelect.addEventListener("change", applyDiffResultFilters);
diffSortDirectionButton.addEventListener("click", toggleDiffSortDirection);
diffClearFilterButton.addEventListener("click", clearDiffResultFilters);
diffRightTextMode.addEventListener("change", () => {
  setDiffRightTextMode(diffRightTextMode.checked);
  if (diffRightTextMode.checked) diffRightText.focus();
});
diffPasteClipboardButton.addEventListener("click", pasteDiffClipboardText);
diffRightText.addEventListener("input", () => {
  diffRightText.dataset.source = "";
  document.body.dataset.diffTextSource = diffRightTextMode.checked ? "text" : "";
});
for (const input of [leftDiffPath, rightDiffPath]) {
  input.addEventListener("keydown", async (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      await runDiffCompare();
    }
  });
}
sqlInput.addEventListener("keydown", async (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
    event.preventDefault();
    await runSQLQuery();
  }
});
sqlInput.addEventListener("input", syncActiveSQLConsoleTabState);
sqlPaneSizeInput?.addEventListener("input", () => {
  applySQLPaneSize(sqlPaneSizeInput.value);
});
paletteInput.addEventListener("input", () => {
  paletteIndex = 0;
  renderCommandPalette();
});
paletteInput.addEventListener("keydown", async (event) => {
  if (event.key === "Escape") {
    event.preventDefault();
    closeCommandPalette();
    return;
  }
  if (event.key === "ArrowDown") {
    event.preventDefault();
    paletteIndex = Math.min(paletteItems.length - 1, paletteIndex + 1);
    renderCommandPalette();
    return;
  }
  if (event.key === "ArrowUp") {
    event.preventDefault();
    paletteIndex = Math.max(0, paletteIndex - 1);
    renderCommandPalette();
    return;
  }
  if (event.key === "Enter") {
    event.preventDefault();
    const command = paletteItems[paletteIndex];
    if (command) await executePaletteCommand(command.id);
  }
});
commandPalette.addEventListener("mousedown", (event) => {
  if (event.target === commandPalette) {
    event.preventDefault();
    closeCommandPalette();
  }
});
shortcutsSearch.addEventListener("input", renderKeyboardShortcuts);
closeShortcutsButton.addEventListener("click", closeKeyboardShortcuts);
applyShortcutPresetButton.addEventListener("click", applyShortcutPreset);
exportShortcutsButton.addEventListener("click", () => executeCommand("settings.exportShortcuts"));
showImportShortcutsButton.addEventListener("click", () => executeCommand("settings.importShortcuts"));
resetAllShortcutsButton.addEventListener("click", resetAllShortcuts);
playMacroButton?.addEventListener("click", () => executeCommand("macro.playLast"));
clearMacroButton?.addEventListener("click", () => executeCommand("macro.clearLast"));
shortcutImportText.addEventListener("input", syncShortcutImportControls);
applyShortcutImportButton.addEventListener("click", applyShortcutImport);
cancelShortcutImportButton.addEventListener("click", cancelShortcutImport);
shortcutsPanel.addEventListener("mousedown", (event) => {
  if (event.target === shortcutsPanel) {
    event.preventDefault();
    closeKeyboardShortcuts();
  }
});
closeSaveAsButton.addEventListener("click", closeSaveAsDialog);
cancelSaveAsButton.addEventListener("click", closeSaveAsDialog);
confirmSaveAsButton.addEventListener("click", confirmSaveAs);
closeDirtyCloseButton.addEventListener("click", closeDirtyClosePanel);
cancelDirtyCloseButton.addEventListener("click", closeDirtyClosePanel);
discardDirtyCloseButton.addEventListener("click", confirmDirtyCloseDiscard);
closeRestoreBackupButton.addEventListener("click", closeRestoreBackupPanel);
cancelRestoreBackupButton.addEventListener("click", closeRestoreBackupPanel);
refreshRestoreBackupsButton.addEventListener("click", loadRestoreBackups);
closeExternalChangeButton.addEventListener("click", closeExternalChangePanel);
keepExternalChangeButton.addEventListener("click", closeExternalChangePanel);
compareExternalChangeButton.addEventListener("click", compareExternalChangeWithDisk);
saveAsExternalChangeButton.addEventListener("click", saveAsExternalChange);
overwriteExternalChangeButton.addEventListener("click", overwriteExternalChangeOnDisk);
reloadExternalChangeButton.addEventListener("click", reloadExternalChangeFromDisk);
closeTransposeConfirmButton.addEventListener("click", closeTransposeConfirmPanel);
cancelTransposeConfirmButton.addEventListener("click", closeTransposeConfirmPanel);
confirmTransposeButton.addEventListener("click", confirmWholeTableTranspose);
closeSplitConfirmButton.addEventListener("click", closeSplitOverwriteConfirmPanel);
cancelSplitConfirmButton.addEventListener("click", closeSplitOverwriteConfirmPanel);
confirmSplitConfirmButton.addEventListener("click", confirmSplitOverwrite);
closeCellValueDialogButton.addEventListener("click", closeCellValueDialog);
applyCellValueDialogButton.addEventListener("click", () => {
  cellValueInput.value = cellValueDialogInput.value;
  applyCellValue();
});
revertCellValueDialogButton.addEventListener("click", revertCellValueInput);
saveAsPanel.addEventListener("mousedown", (event) => {
  if (event.target === saveAsPanel) {
    event.preventDefault();
    closeSaveAsDialog();
  }
});
restoreBackupPanel.addEventListener("mousedown", (event) => {
  if (event.target === restoreBackupPanel) {
    event.preventDefault();
    closeRestoreBackupPanel();
  }
});
externalChangePanel.addEventListener("mousedown", (event) => {
  if (event.target === externalChangePanel) {
    event.preventDefault();
    closeExternalChangePanel();
  }
});
dirtyClosePanel.addEventListener("mousedown", (event) => {
  if (event.target === dirtyClosePanel) {
    event.preventDefault();
    closeDirtyClosePanel();
  }
});
transposeConfirmPanel.addEventListener("mousedown", (event) => {
  if (event.target === transposeConfirmPanel) {
    event.preventDefault();
    closeTransposeConfirmPanel();
  }
});
splitConfirmPanel.addEventListener("mousedown", (event) => {
  if (event.target === splitConfirmPanel) {
    event.preventDefault();
    closeSplitOverwriteConfirmPanel();
  }
});
cellValueDialog.addEventListener("mousedown", (event) => {
  if (event.target === cellValueDialog) {
    event.preventDefault();
    closeCellValueDialog();
  }
});
saveAsPath.addEventListener("keydown", async (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    await confirmSaveAs();
    return;
  }
  if (event.key === "Escape") {
    event.preventDefault();
    closeSaveAsDialog();
  }
});
columnMenu.addEventListener("mousedown", (event) => {
  event.stopPropagation();
});
gridContextMenu.addEventListener("mousedown", (event) => {
  event.stopPropagation();
});
window.addEventListener("mousedown", (event) => {
  if (!columnMenu.hidden && !columnMenu.contains(event.target) && event.target !== canvas) {
    closeColumnMenu();
  }
  if (!gridContextMenu.hidden && !gridContextMenu.contains(event.target) && event.target !== canvas) {
    closeGridContextMenu();
  }
});
columnSortAsc.addEventListener("click", () => executeCommand("column.sortAscending"));
columnSortDesc.addEventListener("click", () => executeCommand("column.sortDescending"));
columnSortLengthAsc.addEventListener("click", () => executeCommand("column.sortLengthAscending"));
columnSortLengthDesc.addEventListener("click", () => executeCommand("column.sortLengthDescending"));
columnAddSortAsc.addEventListener("click", () => executeCommand("column.addSortAscending"));
columnAddSortDesc.addEventListener("click", () => executeCommand("column.addSortDescending"));
columnStableSortToggle.addEventListener("change", () => {
  sortStable = columnStableSortToggle.checked;
  document.body.dataset.sortStable = String(sortStable);
  document.body.dataset.columnMenuStableSort = String(sortStable);
});
columnFilterValue.addEventListener("click", () => executeCommand("column.filterBySelectedValue"));
columnFilterBlank.addEventListener("click", () => executeCommand("column.filterBlanks"));
columnFilterFilled.addEventListener("click", () => executeCommand("column.filterNonBlanks"));
columnTransformMode.addEventListener("change", syncColumnTransformCommand);
columnTransformApply.addEventListener("click", () => executeCommand(syncColumnTransformCommand()));
columnApplyValues.addEventListener("click", applyColumnValueChecklist);
largeValuesQuery.addEventListener("input", () => {
  const job = largeColumnValues;
  if (!job) return;
  job.query = largeValuesQuery.value;
  job.cursor = 0;
  job.previous = false;
  void loadLargeValuesPage(job);
});
largeValuesAll.addEventListener("change", () => {
  const job = largeColumnValues;
  if (!job) return;
  job.all = largeValuesAll.checked;
  job.selected.clear();
  if (job.page) renderLargeValuesPage(job);
});
largeValuesCancel.addEventListener("click", cancelLargeColumnValues);
largeValuesNext.addEventListener("click", () => {
  const job = largeColumnValues;
  if (!job?.page || !job.canNext) return;
  job.cursor = job.page.next;
  job.previous = false;
  void loadLargeValuesPage(job);
});
largeValuesPrevious.addEventListener("click", () => {
  const job = largeColumnValues;
  if (!job?.page?.values.length || !job.canPrevious) return;
  job.cursor = job.page.values[0].id;
  job.previous = true;
  void loadLargeValuesPage(job);
});
columnHide.addEventListener("click", () => {
  const column = columnMenuColumn;
  closeColumnMenu();
  if (column >= 0) {
    selected = { row: selected.row, col: column };
    selectionAnchor = { ...selected };
    hideSelectedColumn();
  }
});
columnShowAll.addEventListener("click", () => {
  closeColumnMenu();
  showAllHiddenColumns();
});
columnClearView.addEventListener("click", async () => {
  closeColumnMenu();
  await clearView();
});
cellValueInput.addEventListener("input", () => {
  syncCellValueDraft(cellValueInput.value);
});
cellValueInput.addEventListener("keydown", (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
    event.preventDefault();
    event.stopPropagation();
    applyCellValue();
    return;
  }
  if (event.key === "Escape" && cellValueInputDirty) {
    event.preventDefault();
    event.stopPropagation();
    revertCellValueInput();
  }
});
applyCellValueButton.addEventListener("click", applyCellValue);
openCellValueDialogButton.addEventListener("click", openCellValueDialog);
toggleCellValueLargeButton.addEventListener("click", toggleCellValueLarge);
revertCellValueButton.addEventListener("click", revertCellValueInput);
cellSeparatorInput.addEventListener("input", updateCellSeparatorFromInput);
cellSeparatorInput.addEventListener("change", () => setCellSeparatorToken(cellSeparatorInput.value));
cellValueDialogInput.addEventListener("input", () => {
  syncCellValueDraft(cellValueDialogInput.value, "dialog");
});
cellValueDialogInput.addEventListener("keydown", (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
    event.preventDefault();
    event.stopPropagation();
    cellValueInput.value = cellValueDialogInput.value;
    applyCellValue();
    return;
  }
  if (event.key === "Escape" && cellValueInputDirty) {
    event.preventDefault();
    event.stopPropagation();
    revertCellValueInput();
    cellValueDialogInput.focus();
    return;
  }
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    closeCellValueDialog();
  }
});
openCellLink.addEventListener("click", (event) => {
  event.preventDefault();
  if (openCellLink.getAttribute("aria-disabled") === "true") {
    status.textContent = linkUnavailableMessage({
      status: document.body.dataset.cellLinkStatus,
      protocol: document.body.dataset.cellLinkProtocol,
    });
    return;
  }
  executeCommand("cell.openLink");
});
cancelOpenLinkButton.addEventListener("click", cancelCustomLinkConfirmDialog);
confirmOpenLinkButton.addEventListener("click", confirmCustomLinkOpen);
linkConfirmDialog.addEventListener("mousedown", (event) => {
  if (event.target === linkConfirmDialog) {
    event.preventDefault();
    cancelCustomLinkConfirmDialog();
  }
});
findButton.addEventListener("click", (event) => focusFindInput({ run: true, target: event.target }));
cancelFindButton.addEventListener("click", cancelFindRequest);
findPrevButton.addEventListener("click", () => findNextMatch(-1));
findNextButton.addEventListener("click", () => findNextMatch(1));
replacePreviewButton.addEventListener("click", (event) => previewReplace({ target: event.target }));
replaceButton.addEventListener("click", (event) => replaceCurrentQuery(false, { target: event.target }));
replaceAllButton.addEventListener("click", (event) => replaceCurrentQuery(true, { target: event.target }));
findCaseButton.addEventListener("click", () => toggleFindOption("case"));
findWholeButton.addEventListener("click", () => toggleFindOption("whole"));
findRegexButton.addEventListener("click", () => toggleFindOption("regex"));
findSelectionButton.addEventListener("click", () => toggleFindOption("selection"));
findScopeSelect.addEventListener("change", () => { invalidateFindState(); draw(); });
findRevealButton.addEventListener("click", () => void revealFindSourceMatch());
filterButton.addEventListener("click", filterCurrentQuery);
recentFilterSelect.addEventListener("change", applyFilterDropdownSelection);
filterBuilderButton.addEventListener("click", openConditionBuilder);
sortButton.addEventListener("click", sortSelectedColumn);
closeConditionButton.addEventListener("click", () => closeConditionBuilder("button"));
conditionOperator.addEventListener("change", updateConditionValueState);
conditionColumn.addEventListener("change", markConditionPreviewDirty);
conditionOperator.addEventListener("change", markConditionPreviewDirty);
conditionValue.addEventListener("input", markConditionPreviewDirty);
conditionPrimaryOpenGroup.addEventListener("change", updateConditionValueState);
conditionPrimaryCloseGroup.addEventListener("change", updateConditionValueState);
conditionPrimaryOpenGroup.addEventListener("change", markConditionPreviewDirty);
conditionPrimaryCloseGroup.addEventListener("change", markConditionPreviewDirty);
conditionTemplateSelect.addEventListener("change", updateCommandState);
useConditionTemplateButton.addEventListener("click", () => executeCommand("condition.useTemplate"));
addConditionButton.addEventListener("click", () => executeCommand("condition.addRow"));
runConditionTreeActionButton.addEventListener("click", runConditionTreeAction);
balanceConditionGroupsButton.addEventListener("click", () => executeCommand("condition.balanceGroups"));
clearConditionGroupsButton.addEventListener("click", () => executeCommand("condition.clearGroups"));
groupAllConditionsButton.addEventListener("click", () => executeCommand("condition.groupAll"));
conditionAllAndButton.addEventListener("click", () => executeCommand("condition.allAnd"));
conditionAllOrButton.addEventListener("click", () => executeCommand("condition.allOr"));
conditionRows.addEventListener("change", updateConditionValueState);
conditionRows.addEventListener("change", markConditionPreviewDirty);
conditionRows.addEventListener("input", () => {
  document.body.dataset.conditionRowCount = String(1 + conditionRows.querySelectorAll(".condition-row-extra").length);
  markConditionPreviewDirty();
});
conditionRows.addEventListener("click", (event) => {
  const button = event.target.closest("[data-condition-action]");
  if (!button || button.disabled) return;
  const row = button.closest(".condition-row-extra");
  const index = Number(row?.dataset.conditionIndex ?? -1);
  setActiveConditionRowIndex(index);
  if (button.dataset.conditionAction === "remove") {
    void executeCommand("condition.removeRow");
  } else if (button.dataset.conditionAction === "row-menu") {
    runConditionRowMenuAction(index, row?.querySelector(".condition-row-action-select")?.value || "");
  } else if (button.dataset.conditionAction === "duplicate") {
    void executeCommand("condition.duplicateRow");
  } else if (button.dataset.conditionAction === "group-previous") {
    void executeCommand("condition.groupRow");
  } else if (button.dataset.conditionAction === "ungroup-previous") {
    void executeCommand("condition.ungroupRow");
  } else if (button.dataset.conditionAction === "move-up") {
    void executeCommand("condition.moveRowUp");
  } else if (button.dataset.conditionAction === "move-down") {
    void executeCommand("condition.moveRowDown");
  }
});
conditionRows.addEventListener("pointerdown", (event) => {
  const row = event.target.closest(".condition-row-extra");
  if (!row || !conditionRows.contains(row)) return;
  setActiveConditionRowIndex(Number(row.dataset.conditionIndex ?? -1));
  updateCommandState();
});
conditionRows.addEventListener("focusin", (event) => {
  const row = event.target.closest(".condition-row-extra");
  if (!row || !conditionRows.contains(row)) return;
  setActiveConditionRowIndex(Number(row.dataset.conditionIndex ?? -1));
  updateCommandState();
});
conditionRows.addEventListener("input", (event) => {
  const row = event.target.closest(".condition-row-extra");
  if (!row || !conditionRows.contains(row)) return;
  setActiveConditionRowIndex(Number(row.dataset.conditionIndex ?? -1));
  updateCommandState();
});
conditionRows.addEventListener("change", (event) => {
  const row = event.target.closest(".condition-row-extra");
  if (!row || !conditionRows.contains(row)) return;
  setActiveConditionRowIndex(Number(row.dataset.conditionIndex ?? -1));
  updateCommandState();
});
previewConditionButton.addEventListener("click", () => executeCommand("condition.preview"));
applyConditionButton.addEventListener("click", () => executeCommand("condition.apply"));
clearConditionButton.addEventListener("click", () => executeCommand("view.clear"));
conditionPanel.addEventListener("mousedown", (event) => {
  if (event.target === conditionPanel) {
    event.preventDefault();
    closeConditionBuilder("overlay");
  }
});
conditionPanel.addEventListener("keydown", handleConditionBuilderEscape);
for (const input of [
  conditionColumn,
  conditionOperator,
  conditionValue,
]) {
  input.addEventListener("keydown", handleConditionBuilderEnter);
}
conditionRows.addEventListener("keydown", async (event) => {
  if (handleConditionBuilderRowShortcut(event)) return;
  await handleConditionBuilderEnter(event);
});
commandInput.addEventListener("keydown", async (event) => {
  if (event.key !== "Enter") return;
  event.preventDefault();
  await findNextMatch(event.shiftKey ? -1 : 1);
});
commandInput.addEventListener("input", invalidateFindState);
replaceInput.addEventListener("input", clearReplacePreview);
window.addEventListener("resize", resize);
window.addEventListener("pagehide", saveWindowGeometryNow);
window.addEventListener("pagehide", () => {
  stopLargeColumnValues();
  largeViews.close();
  for (const id of largeFindJobs.keys()) stopLargeFindJob(id);
  for (const transfer of pendingFileTransfers.values()) void transfer.close();
  for (const [id, transfer] of fileTransfers) {
    void transfer.close();
    void fetch("/api/close", { method: "POST", keepalive: true, headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ documentId: id, force: true }) }).catch(() => {});
  }
  pendingFileTransfers.clear();
  fileTransfers.clear();
  stopLargeReadChecks();
  largeCopyController?.abort();
  windowRequestController?.abort();
  if (fileStatusTimer) clearInterval(fileStatusTimer);
  fileStatusTimer = 0;
});
if ("ResizeObserver" in window) {
  const gridResizeObserver = new ResizeObserver(resize);
  gridResizeObserver.observe(gridFrame);
}
canvas.tabIndex = 0;
profilePanel.tabIndex = -1;
loadCommandRegistry();
resize();
renderFileList();
dirtyDraftStoreReady = initializeDirtyDrafts();
dirtyDraftStoreReady.catch((error) => {
  status.textContent = tf("recovery.status.saveFailed", { message: error.message });
});
renderSQLHistory();
renderFormatPresetSelect();
refreshFilterDropdown();
renderSettingsPanel();
syncStatusbarSurface("grid");
syncPlatformDialogButtonOrder();
syncCommandMacroState();
openInitialURLTarget();
maybeRunStartupUpdateCheck();
