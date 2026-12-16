const Clutter = imports.gi.Clutter;
const GLib = imports.gi.GLib;
const Pango = imports.gi.Pango;
const St = imports.gi.St;
const Desklet = imports.ui.desklet;
const DeskletManager = imports.ui.deskletManager;
const Main = imports.ui.main;
const Settings = imports.ui.settings;

const NOTES_DIR = GLib.get_user_data_dir() + "/desk-note";
const SAVE_DELAY = 1;       // 停止輸入幾秒後存檔
const IDLE_STOP = 120;      // 編輯時會獨佔鍵盤滑鼠，閒置太久就結束，才不會擋住螢幕鎖定
const PADDING = 14;
const GRID = 10;            // 組件高度進位到這個的倍數，方便排版
const INK = "#efefef";
const FAINT = "#9c9c9c";
const BORDER = "#383838";
const ACCENT = "#338ced";   // 編輯中的外框

class DeskNote extends Desklet.Desklet {
    constructor(metadata, deskletId) {
        super(metadata, deskletId);
        this._editing = false;
        this._saveTimer = 0;
        this._idleTimer = 0;
        this._capturedId = 0;
        this._path = `${NOTES_DIR}/note-${deskletId}.txt`;
        this._text = this._load();

        this.settings = new Settings.DeskletSettings(this, metadata.uuid, deskletId);
        for (const [key, prop] of [["font-size", "fontSize"], ["width", "noteWidth"],
            ["height", "noteHeight"], ["opacity", "opacity"]])
            this.settings.bind(key, prop, () => this._applyStyle());

        this.setHeader("桌面便條");
        this._build();
        this._setEditing(false);
    }

    _build() {
        this._entry = new St.Entry({ track_hover: false, can_focus: true });
        const text = this._entry.clutter_text;
        text.single_line_mode = false;
        text.activatable = false;       // Enter 換行
        text.line_wrap = true;
        text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        text.y_align = Clutter.ActorAlign.START;
        text.set_text(this._text);
        text.connect("text-changed", () => this._onTextChanged());
        text.connect("cursor-changed", () => this._scrollToCursor());
        text.connect("key-press-event", (actor, event) => {
            this._restartIdleTimer();
            // 選字途中的 Esc 留給輸入法
            const composing = Main.inputMethod && Main.inputMethod._preeditStr;
            if (event.get_key_symbol() !== Clutter.KEY_Escape || composing)
                return Clutter.EVENT_PROPAGATE;
            this._stopEditing();
            return Clutter.EVENT_STOP;
        });

        const viewport = new St.BoxLayout({ vertical: true });
        viewport.add(this._entry, { expand: true, y_fill: false, y_align: St.Align.START });
        this._scroll = new St.ScrollView({
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
        });
        this._scroll.add_actor(viewport);

        this._box = new St.BoxLayout({ vertical: true });
        this._placeholder = new St.Label({ text: "點一下寫便條", style: `color: ${FAINT};` });
        viewport.insert_child_at_index(this._placeholder, 0);
        this._box.add_actor(this._scroll);
        this.setContent(this._box);
    }

    _applyStyle() {
        this._box.style = `width: ${this.noteWidth}px; padding: ${PADDING}px; border-radius: 12px;` +
            `border: 1px solid ${this._editing ? ACCENT : BORDER};` +
            `background-color: rgba(25, 25, 25, ${this.opacity});`;
        this._scroll.style = `height: ${this._textHeight()}px;`;
        this._entry.style = `font-size: ${this.fontSize}px; color: ${INK}; caret-color: ${INK};` +
            `selection-background-color: #1757ac; selected-color: ${INK};` +
            `min-height: 0; width: ${this.noteWidth - 12}px;` +
            "border: none; border-radius: 0; padding: 0; margin: 0;" +
            "background-color: transparent; background-gradient-direction: none; box-shadow: none;";
    }

    // 文字區的高度，讓加上內距和外框後的總高是 GRID 的倍數
    _textHeight() {
        const around = 2 * (PADDING + 1);
        return Math.ceil((this.noteHeight + around) / GRID) * GRID - around;
    }

    // 沒在編輯時文字不接收滑鼠，點擊和拖曳才會交給整張便條
    _setEditing(editing) {
        this._editing = editing;
        const text = this._entry.clutter_text;
        for (const actor of [this._entry, text]) actor.reactive = editing;
        text.editable = editing;
        text.selectable = editing;
        text.cursor_visible = editing;
        this._placeholder.visible = !editing && !this._text;
        this._applyStyle();
    }

    on_desklet_added_to_desktop() {
        // Cinnamon 重新載入後不會馬上接收點擊，要主動請它更新
        GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            DeskletManager.mouseTrackEnabled = -1;
            DeskletManager.checkMouseTracking();
            return GLib.SOURCE_REMOVE;
        });
    }

    on_desklet_clicked(event) {
        if (!this._editing && event.get_button() === 1) this._startEditing(event);
    }

    _startEditing(event) {
        if (!Main.pushModal(this.actor)) return;
        this._draggable.inhibit = true;     // 拖曳要用來選取文字
        this._setEditing(true);
        this._capturedId = global.stage.connect("captured-event", (s, e) => this._onCaptured(e));
        const text = this._entry.clutter_text;
        text.grab_key_focus();
        // 游標放在點的位置
        const [ok, x, y] = text.transform_stage_point(...event.get_coords());
        const position = ok ? text.coords_to_position(x, y) : -1;
        text.set_cursor_position(position);
        text.set_selection_bound(position);
        this._restartIdleTimer();
    }

    _stopEditing() {
        if (!this._editing) return;
        this._clearTimer("_idleTimer");
        global.stage.disconnect(this._capturedId);
        this._capturedId = 0;
        const text = this._entry.clutter_text;
        text.set_selection_bound(text.get_cursor_position());
        Main.popModal(this.actor);
        this._draggable.inhibit = global.settings.get_boolean("lock-desklets");
        this._save();
        this._setEditing(false);
    }

    _onCaptured(event) {
        const type = event.type();
        if (type !== Clutter.EventType.BUTTON_PRESS && type !== Clutter.EventType.BUTTON_RELEASE)
            return Clutter.EVENT_PROPAGATE;
        this._restartIdleTimer();
        const [x, y] = event.get_coords();
        const [left, top] = this.actor.get_transformed_position();
        const [w, h] = this.actor.get_transformed_size();
        if (x >= left && x < left + w && y >= top && y < top + h)
            // 編輯時不開右鍵選單，它會和這裡搶輸入
            return event.get_button() === 3 ? Clutter.EVENT_STOP : Clutter.EVENT_PROPAGATE;
        if (type === Clutter.EventType.BUTTON_PRESS) this._stopEditing();
        return Clutter.EVENT_STOP;
    }

    _scrollToCursor() {
        if (!this._editing) return;
        const text = this._entry.clutter_text;
        const [ok, , y, line] = text.position_to_coords(text.get_cursor_position());
        if (!ok) return;
        const adjustment = this._scroll.vscroll.adjustment;
        const page = this._textHeight();
        // 內容剛變長時 upper 還沒更新，先放寬，否則捲動會被截斷
        if (y + line > adjustment.upper) adjustment.upper = y + line;
        if (y < adjustment.value) adjustment.value = y;
        else if (y + line > adjustment.value + page) adjustment.value = y + line - page;
    }

    _onTextChanged() {
        this._text = this._entry.clutter_text.get_text();
        this._clearTimer("_saveTimer");
        this._saveTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, SAVE_DELAY, () => {
            this._saveTimer = 0;
            this._save();
            return GLib.SOURCE_REMOVE;
        });
    }

    _restartIdleTimer() {
        if (!this._editing) return;
        this._clearTimer("_idleTimer");
        this._idleTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, IDLE_STOP, () => {
            this._idleTimer = 0;
            this._stopEditing();
            return GLib.SOURCE_REMOVE;
        });
    }

    _clearTimer(name) {
        if (this[name]) GLib.source_remove(this[name]);
        this[name] = 0;
    }

    _load() {
        this._saved = "";
        if (GLib.file_test(this._path, GLib.FileTest.EXISTS)) {
            try {
                const [, bytes] = GLib.file_get_contents(this._path);
                this._saved = new TextDecoder().decode(bytes);
            } catch (e) {
                global.logError(e);
                // 讀不到就改存別的檔名，不要蓋掉原本的內容
                this._path += ".new";
            }
        }
        return this._saved;
    }

    _save() {
        this._clearTimer("_saveTimer");
        if (this._text === this._saved) return;
        try {
            GLib.mkdir_with_parents(NOTES_DIR, 0o700);
            GLib.file_set_contents(this._path, this._text);
            this._saved = this._text;
        } catch (e) {
            global.logError(e);
            Main.notify("桌面便條", "存檔失敗：" + e.message);
        }
    }

    on_desklet_removed() {
        this._stopEditing();
        this._save();
        // 重新載入時，新組件會比這裡先登記好設定；finalize 會把它一起刪掉，所以要放回去
        const registered = Main.settingsManager.uuids[this.metadata.uuid];
        const current = registered[this.settings.instanceId];
        this.settings.finalize();
        if (current !== this.settings) registered[this.settings.instanceId] = current;
    }
}

function main(metadata, deskletId) {
    return new DeskNote(metadata, deskletId);
}
