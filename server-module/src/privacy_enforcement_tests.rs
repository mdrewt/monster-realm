//! The [DEL-06] crate-wide deletion-gate census.
//!
//! EARS under gate. WHEN a reducer writes any manifest-classified table
//! without the gate call or `STATE_TRANSITION_OWNERS` membership THE SYSTEM
//! SHALL fail CI. WHEN a reducer writes any manifest-classified
//! table outside `STATE_TRANSITION_OWNERS` THE SYSTEM SHALL require a preceding
//! deletion-guard call — a `require_*` wrapper over the rejection predicate,
//! spelled as ADR-0248 D1 pins it — mechanically enforced.
//!
//! OWNERSHIP SPLIT. The `rb45_*` tests and the rosters below are GATING: they are
//! revised from ADR-0258 and the slice plan, NEVER edited to fit an engine. The
//! `census` module is the implementation half; the rest of the file is its contract.

use std::collections::BTreeSet;

// ---------------------------------------------------------------------------
// The census engine (implementation half)
// ---------------------------------------------------------------------------

mod census {
    use std::collections::btree_map::Entry;
    use std::collections::{BTreeMap, BTreeSet, VecDeque};
    use syn::visit::Visit;
    use syn::{Expr, Item, Pat, Stmt};

    pub(super) const WRITE_VERBS: &[&str] = &[
        "insert",
        "try_insert",
        "update",
        "delete",
        "clear",
        "insert_or_update",
        "try_insert_or_update",
    ];

    // --- Vocabulary ---------------------------------------------------------
    // Every name below is compared against an AST ident or path segment. The
    // engine never searches source text: a shape the parser cannot classify is
    // a hard error, never an approximation.

    const ROOT: &str = "crate";
    const GUARD_MODULE: &str = "guards";
    const ACCOUNT_MODULE: &str = "accounts";
    const SELF_SEGMENT: &str = "self";
    const REQUIRE_NOT_DELETING: &str = "require_not_deleting";
    const REQUIRE_SUBJECT: &str = "require_subject_not_deleting";
    const REQUIRE_COMMITMENT: &str = "require_commitment_predates_deletion";
    const PENDING_PREDICATE: &str = "is_pending_deletion";
    const REJECT_PREDICATE: &str = "should_reject_for_deletion";
    /// The only three wrapper spellings ADR-0248 D1 pins as gate shape (a).
    const GATE_WRAPPERS: &[&str] = &[REQUIRE_NOT_DELETING, REQUIRE_SUBJECT, REQUIRE_COMMITMENT];
    /// Guard-family fn names that may only be DEFINED in guards or accounts.
    const GUARD_FN_NAMES: &[&str] = &[
        REQUIRE_NOT_DELETING,
        REQUIRE_SUBJECT,
        REQUIRE_COMMITMENT,
        PENDING_PREDICATE,
        REJECT_PREDICATE,
    ];
    const LIFECYCLE_ARGS: &[&str] = &["init", "client_connected", "client_disconnected"];
    /// Chain methods that turn a table handle into rows, so a binding of such a
    /// chain is a row, never a handle alias.
    const ROW_METHODS: &[&str] = &["iter", "count", "len"];
    const HANDLE_SUFFIX: &str = "TableHandle";
    const TABLE_TRAIT: &str = "Table";
    const CTX_TYPE: &str = "ReducerContext";
    const SENDER_METHOD: &str = "sender";
    const HOST_IDENTITY_METHOD: &str = "database_identity";
    const OK_VARIANT: &str = "Ok";
    const TEST_CFG: &str = "test";
    const CFG_ATTR: &str = "cfg";
    const DOC_ATTR: &str = "doc";
    const REDUCER_ATTR: &str = "reducer";
    const TABLE_ATTR: &str = "table";
    const PROCEDURE_ATTR: &str = "procedure";
    /// The one module that may declare a procedure.
    const PROCEDURE_MODULE: &str = "account_checks";
    const SCHEDULED_ARG: &str = "scheduled";
    const WILDCARD: &str = "_";
    const LIB_STEM: &str = "lib";
    const SRC_DIR: &str = "src";

    /// Manifest tables whose `DeletionPolicy` is not `NotOwned`, read from the
    /// real `crate::schema::DATA_LIFECYCLE_MANIFEST`.
    pub(super) fn classified_tables() -> BTreeSet<&'static str> {
        crate::schema::DATA_LIFECYCLE_MANIFEST
            .iter()
            .filter(|entry| !matches!(entry.policy, crate::schema::DeletionPolicy::NotOwned))
            .map(|entry| entry.table)
            .collect()
    }

    /// The real corpus: `[("crate", lib.rs source), (module, module source)…]`,
    /// derived by parsing lib.rs and read through `env!("CARGO_MANIFEST_DIR")`.
    pub(super) fn real_sources() -> Result<Vec<(String, String)>, CensusError> {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(SRC_DIR);
        let root_source = read_module(&dir, LIB_STEM, ROOT)?;
        let root_file = parse_module(ROOT, &root_source)?;
        let mut out = vec![(String::from(ROOT), root_source)];
        for item in &root_file.items {
            let Item::Mod(item_mod) = item else { continue };
            if let RootMod::Scanned = classify_root_mod(item_mod)? {
                let name = item_mod.ident.to_string();
                let source = read_module(&dir, &name, &name)?;
                out.push((name, source));
            }
        }
        Ok(out)
    }

    pub(super) fn census(
        sources: &[(String, String)],
        classified: &BTreeSet<&str>,
        owners: &[&str],
    ) -> Result<Report, CensusError> {
        census_parsed(&parse_sources(sources)?, classified, owners)
    }

    /// The parse half of [`census`], for a caller that censuses one corpus more than once.
    pub(super) fn parse_sources(
        sources: &[(String, String)],
    ) -> Result<Vec<(&str, syn::File)>, CensusError> {
        let mut files: Vec<(&str, syn::File)> = Vec::with_capacity(sources.len());
        for (module, source) in sources {
            files.push((module.as_str(), parse_module(module, source)?));
        }
        Ok(files)
    }

    pub(super) fn census_parsed(
        files: &[(&str, syn::File)],
        classified: &BTreeSet<&str>,
        owners: &[&str],
    ) -> Result<Report, CensusError> {
        let corpus = Corpus::collect(files)?;
        let tables: BTreeSet<String> = classified.iter().map(|t| (*t).to_string()).collect();
        Ok(Report {
            verdicts: corpus.verdicts(&tables, owners)?,
            modules: files.iter().map(|(name, _)| (*name).to_string()).collect(),
        })
    }

    #[derive(Debug)]
    pub(super) struct Report {
        pub verdicts: BTreeMap<String, Verdict>,
        pub modules: Vec<String>,
    }

    impl Report {
        pub(super) fn ungated(&self) -> BTreeSet<&str> {
            self.names_with(|verdict| matches!(verdict, Verdict::Ungated { .. }))
        }

        pub(super) fn names_with(&self, pred: impl Fn(&Verdict) -> bool) -> BTreeSet<&str> {
            self.verdicts
                .iter()
                .filter(|(_, verdict)| pred(verdict))
                .map(|(name, _)| name.as_str())
                .collect()
        }
    }

    #[derive(Debug, Clone, PartialEq, Eq)]
    pub(super) enum Verdict {
        Owner,
        Lifecycle,
        Scheduled,
        NoClassifiedWrites,
        Gated {
            gate_stmt: usize,
            first_write_stmt: usize,
        },
        Ungated {
            writes: BTreeSet<String>,
            first_write_stmt: usize,
            gate_stmt: Option<usize>,
            via: Vec<String>,
        },
        /// A procedure, and every classified table its body reaches.
        Procedure {
            writes: BTreeSet<String>,
        },
    }

    #[derive(Debug, Clone, PartialEq, Eq)]
    pub(super) enum CensusError {
        Parse { module: String, msg: String },
        MissingModuleFile { module: String },
        DuplicateReducer { name: String },
        UnsupportedShape { module: String, what: String },
    }

    // --- Source access ------------------------------------------------------

    /// A module file that is simply absent is `MissingModuleFile`; any other io
    /// failure (a permission error, a non-UTF-8 byte) reports its real cause
    /// rather than masquerading as an absent module.
    fn read_module(dir: &std::path::Path, stem: &str, module: &str) -> Result<String, CensusError> {
        std::fs::read_to_string(dir.join(format!("{stem}.rs"))).map_err(|err| {
            if err.kind() == std::io::ErrorKind::NotFound {
                CensusError::MissingModuleFile {
                    module: String::from(module),
                }
            } else {
                CensusError::Parse {
                    module: String::from(module),
                    msg: err.to_string(),
                }
            }
        })
    }

    fn parse_module(module: &str, source: &str) -> Result<syn::File, CensusError> {
        syn::parse_file(source).map_err(|err| CensusError::Parse {
            module: String::from(module),
            msg: err.to_string(),
        })
    }

    fn shape(module: &str, what: String) -> CensusError {
        CensusError::UnsupportedShape {
            module: String::from(module),
            what,
        }
    }

    // --- Crate-root module roster ------------------------------------------

    enum RootMod {
        Scanned,
        Skipped,
    }

    /// A crate-root `mod` is SKIPPED when any of its attributes is exactly a
    /// test cfg, and SCANNED when it declares a file and carries nothing but
    /// doc comments. Every other attribute set, and every inline body, is
    /// refused rather than guessed.
    fn classify_root_mod(item_mod: &syn::ItemMod) -> Result<RootMod, CensusError> {
        let ident = item_mod.ident.to_string();
        let mut other_cfg = false;
        for attr in &item_mod.attrs {
            if attr_name(attr).as_deref() == Some(CFG_ATTR) {
                if is_test_cfg(attr) {
                    return Ok(RootMod::Skipped);
                }
                other_cfg = true;
            }
        }
        if other_cfg {
            let what = format!("module {ident} carries a cfg attribute other than the test one");
            return Err(shape(ROOT, what));
        }
        if item_mod
            .attrs
            .iter()
            .any(|attr| attr_name(attr).as_deref() != Some(DOC_ATTR))
        {
            let what =
                format!("module {ident} carries an unsupported attribute set at the crate root");
            return Err(shape(ROOT, what));
        }
        if item_mod.content.is_some() {
            let what = format!("inline module {ident} at the crate root");
            return Err(shape(ROOT, what));
        }
        Ok(RootMod::Scanned)
    }

    // --- Attribute helpers --------------------------------------------------

    fn attr_name(attr: &syn::Attribute) -> Option<String> {
        attr.path().segments.last().map(|s| s.ident.to_string())
    }

    fn attr_ident_arg(attr: &syn::Attribute) -> Option<String> {
        match &attr.meta {
            syn::Meta::List(list) => syn::parse2::<syn::Ident>(list.tokens.clone())
                .ok()
                .map(|ident| ident.to_string()),
            _ => None,
        }
    }

    fn is_test_cfg(attr: &syn::Attribute) -> bool {
        attr_ident_arg(attr).is_some_and(|arg| arg == TEST_CFG)
    }

    fn carries_test_cfg(attrs: &[syn::Attribute]) -> bool {
        attrs
            .iter()
            .any(|attr| attr_name(attr).as_deref() == Some(CFG_ATTR) && is_test_cfg(attr))
    }

    fn carries_attr(attrs: &[syn::Attribute], name: &str) -> bool {
        attrs
            .iter()
            .any(|attr| attr_name(attr).as_deref() == Some(name))
    }

    /// `Some(attribute argument)` when the item carries a reducer attribute;
    /// the inner `None` is the argument-less spelling.
    fn reducer_arg(attrs: &[syn::Attribute]) -> Option<Option<String>> {
        attrs
            .iter()
            .find(|attr| attr_name(attr).as_deref() == Some(REDUCER_ATTR))
            .map(attr_ident_arg)
    }

    fn path_segments(path: &syn::Path) -> Vec<String> {
        path.segments
            .iter()
            .map(|segment| segment.ident.to_string())
            .collect()
    }

    fn path_tail(path: &syn::Path) -> String {
        path.segments
            .last()
            .map_or_else(|| String::from("an unnamed path"), |s| s.ident.to_string())
    }

    /// The alias an import binds, if any. `use x as _;` binds no name and is
    /// therefore not a rename.
    fn use_rename(tree: &syn::UseTree) -> Option<String> {
        match tree {
            syn::UseTree::Path(inner) => use_rename(&inner.tree),
            syn::UseTree::Group(group) => group.items.iter().find_map(use_rename),
            syn::UseTree::Rename(rename) if rename.rename != WILDCARD => {
                Some(rename.rename.to_string())
            }
            _ => None,
        }
    }

    fn extern_rename(item: &syn::ItemExternCrate) -> Option<String> {
        item.rename
            .as_ref()
            .map(|(_, ident)| ident)
            .filter(|ident| *ident != WILDCARD)
            .map(ToString::to_string)
    }

    // --- Type probes --------------------------------------------------------

    /// Does a signature, bound or type alias name the reducer context or a
    /// table handle? A mention inside a bare fn type's PARAMETER list does not
    /// count: such a type aliases a callback, not a context or a handle, and
    /// the crate's own `ExportRows` registry is exactly that shape.
    #[derive(Default)]
    struct TypeProbe {
        context: bool,
        handle: bool,
        opaque: usize,
        callback: usize,
    }

    impl<'ast> Visit<'ast> for TypeProbe {
        fn visit_type_impl_trait(&mut self, node: &'ast syn::TypeImplTrait) {
            self.opaque += 1;
            syn::visit::visit_type_impl_trait(self, node);
            self.opaque -= 1;
        }

        fn visit_type_bare_fn(&mut self, node: &'ast syn::TypeBareFn) {
            self.callback += 1;
            for input in &node.inputs {
                self.visit_bare_fn_arg(input);
            }
            self.callback -= 1;
            self.visit_return_type(&node.output);
        }

        fn visit_path_segment(&mut self, segment: &'ast syn::PathSegment) {
            if self.callback == 0 {
                let ident = segment.ident.to_string();
                if ident == CTX_TYPE {
                    self.context = true;
                }
                if ident.ends_with(HANDLE_SUFFIX) {
                    self.handle = true;
                }
                let parameterised =
                    matches!(segment.arguments, syn::PathArguments::AngleBracketed(_));
                if ident == TABLE_TRAIT && (self.opaque > 0 || parameterised) {
                    self.handle = true;
                }
            }
            syn::visit::visit_path_segment(self, segment);
        }
    }

    fn probe_signature(sig: &syn::Signature) -> TypeProbe {
        let mut probe = TypeProbe::default();
        probe.visit_signature(sig);
        probe
    }

    fn probe_type(ty: &syn::Type) -> TypeProbe {
        let mut probe = TypeProbe::default();
        probe.visit_type(ty);
        probe
    }

    // --- Corpus collection --------------------------------------------------

    struct FnBody {
        module: String,
        name: String,
        block: syn::Block,
        reducer: Option<Option<String>>,
        procedure: bool,
        bindings: BTreeSet<String>,
    }

    /// Every ident a fn binds as a VALUE — parameters, `let`s, closure and
    /// match patterns. A bare path naming one of them is that binding, never
    /// the fn item of the same name: Rust resolves the binding first, and a
    /// struct-literal field shorthand (`PlaytestEvent { hp_permille }`) is
    /// exactly that shape next to a same-module `fn hp_permille`.
    #[derive(Default)]
    struct BindingScan {
        names: BTreeSet<String>,
    }

    impl<'ast> Visit<'ast> for BindingScan {
        fn visit_pat_ident(&mut self, binding: &'ast syn::PatIdent) {
            self.names.insert(binding.ident.to_string());
            syn::visit::visit_pat_ident(self, binding);
        }
    }

    fn value_bindings(item_fn: &syn::ItemFn) -> BTreeSet<String> {
        let mut scan = BindingScan::default();
        scan.visit_signature(&item_fn.sig);
        scan.visit_block(&item_fn.block);
        scan.names
    }

    struct Corpus {
        fns: Vec<FnBody>,
        module_set: BTreeSet<String>,
        scheduled: BTreeSet<String>,
        reducers: BTreeSet<String>,
    }

    impl Corpus {
        fn collect(files: &[(&str, syn::File)]) -> Result<Self, CensusError> {
            let mut corpus = Corpus {
                fns: Vec::new(),
                module_set: files.iter().map(|(name, _)| (*name).to_string()).collect(),
                scheduled: BTreeSet::new(),
                reducers: BTreeSet::new(),
            };
            for (module, file) in files {
                for item in &file.items {
                    corpus.scan_item(module, item)?;
                }
            }
            Ok(corpus)
        }

        fn scan_item(&mut self, module: &str, item: &Item) -> Result<(), CensusError> {
            match item {
                Item::Macro(item_macro) => Err(shape(module, macro_refusal(item_macro))),
                Item::Mod(item_mod) => scan_mod(module, item_mod),
                Item::Use(item_use) => match use_rename(&item_use.tree) {
                    Some(alias) => Err(shape(module, format!("use as rename binding {alias}"))),
                    None => Ok(()),
                },
                Item::ExternCrate(item_extern) => match extern_rename(item_extern) {
                    Some(alias) => Err(shape(
                        module,
                        format!("extern crate use as rename binding {alias}"),
                    )),
                    None => Ok(()),
                },
                Item::Type(item_type) => {
                    let subject = format!("type alias {}", item_type.ident);
                    refuse_named(module, &probe_type(&item_type.ty), &subject)
                }
                Item::Impl(item_impl) => {
                    for inner in &item_impl.items {
                        if let syn::ImplItem::Fn(method) = inner {
                            let subject =
                                format!("an implementation block fn {}", method.sig.ident);
                            refuse_named(module, &probe_signature(&method.sig), &subject)?;
                        }
                    }
                    Ok(())
                }
                Item::Struct(item_struct) => {
                    self.collect_schedule_targets(&item_struct.attrs);
                    Ok(())
                }
                Item::Fn(item_fn) => self.scan_fn(module, item_fn),
                _ => Ok(()),
            }
        }

        fn scan_fn(&mut self, module: &str, item_fn: &syn::ItemFn) -> Result<(), CensusError> {
            let name = item_fn.sig.ident.to_string();
            let procedure = carries_attr(&item_fn.attrs, PROCEDURE_ATTR);
            if procedure && module != PROCEDURE_MODULE {
                let what = format!("procedure attribute on {name} outside {PROCEDURE_MODULE}");
                return Err(shape(module, what));
            }
            if probe_signature(&item_fn.sig).handle {
                let what = format!("fn {name} has a table handle in its signature");
                return Err(shape(module, what));
            }
            if GUARD_FN_NAMES.contains(&name.as_str())
                && module != GUARD_MODULE
                && module != ACCOUNT_MODULE
            {
                let what = format!("shadow definition of the guard fn {name}");
                return Err(shape(module, what));
            }
            let reducer = reducer_arg(&item_fn.attrs);
            if reducer.is_some() && !self.reducers.insert(name.clone()) {
                return Err(CensusError::DuplicateReducer { name });
            }
            self.fns.push(FnBody {
                module: String::from(module),
                name,
                block: (*item_fn.block).clone(),
                reducer,
                procedure,
                bindings: value_bindings(item_fn),
            });
            Ok(())
        }

        /// The scheduled reducer roster: the ident inside the schedule argument
        /// of any table attribute in the corpus (never the parameter type).
        fn collect_schedule_targets(&mut self, attrs: &[syn::Attribute]) {
            for attr in attrs {
                if attr_name(attr).as_deref() != Some(TABLE_ATTR) {
                    continue;
                }
                let parsed = attr.parse_args_with(
                    syn::punctuated::Punctuated::<syn::Meta, syn::Token![,]>::parse_terminated,
                );
                let Ok(args) = parsed else { continue };
                for meta in args {
                    let syn::Meta::List(list) = meta else {
                        continue;
                    };
                    if !list.path.is_ident(SCHEDULED_ARG) {
                        continue;
                    }
                    if let Ok(ident) = syn::parse2::<syn::Ident>(list.tokens.clone()) {
                        self.scheduled.insert(ident.to_string());
                    }
                }
            }
        }
    }

    /// A signature or type alias that names the reducer context or a table
    /// handle hides exactly what the walker reads structurally, so it is
    /// refused in the words of whatever spelled it.
    fn refuse_named(module: &str, probe: &TypeProbe, subject: &str) -> Result<(), CensusError> {
        if probe.context {
            return Err(shape(module, format!("{subject} names a reducer context")));
        }
        if probe.handle {
            return Err(shape(module, format!("{subject} names a table handle")));
        }
        Ok(())
    }

    fn macro_refusal(item_macro: &syn::ItemMacro) -> String {
        match &item_macro.ident {
            Some(ident) => format!("macro definition {ident} at item position"),
            None => format!(
                "macro invocation {} at item position",
                path_tail(&item_macro.mac.path)
            ),
        }
    }

    fn scan_mod(module: &str, item_mod: &syn::ItemMod) -> Result<(), CensusError> {
        if module == ROOT {
            classify_root_mod(item_mod)?;
            return Ok(());
        }
        if carries_test_cfg(&item_mod.attrs) {
            return Ok(());
        }
        let what = format!("nested module {} without a test attribute", item_mod.ident);
        Err(shape(module, what))
    }

    // --- Crate-local call resolution ---------------------------------------

    struct Resolver {
        index: BTreeMap<(String, String), Vec<usize>>,
        by_name: BTreeMap<String, Vec<usize>>,
        modules: BTreeSet<String>,
    }

    impl Resolver {
        fn build(fns: &[FnBody], modules: &BTreeSet<String>) -> Self {
            let mut index: BTreeMap<(String, String), Vec<usize>> = BTreeMap::new();
            let mut by_name: BTreeMap<String, Vec<usize>> = BTreeMap::new();
            for (idx, entry) in fns.iter().enumerate() {
                index
                    .entry((entry.module.clone(), entry.name.clone()))
                    .or_default()
                    .push(idx);
                by_name.entry(entry.name.clone()).or_default().push(idx);
            }
            Resolver {
                index,
                by_name,
                modules: modules.clone(),
            }
        }

        /// EVERY fn of that name in that module — a cfg-paired twin is a second
        /// definition, and dropping one of them loses its writes.
        fn in_module(&self, module: &str, name: &str) -> &[usize] {
            self.index
                .get(&(String::from(module), String::from(name)))
                .map_or(&[], Vec::as_slice)
        }

        /// Resolution that never guesses: a bare name binds inside its own
        /// module, and every other form names its module explicitly. This is
        /// the fn-pointer tripwire's vocabulary, where a by-name sweep would
        /// fire on any local that happens to share a name with some fn.
        fn resolve_qualified(&self, module: &str, segments: &[String]) -> &[usize] {
            let Some(name) = segments.last() else {
                return &[];
            };
            match segments.len() {
                1 => self.in_module(module, name),
                2 if segments[0] == SELF_SEGMENT => self.in_module(module, name),
                2 if segments[0] == ROOT => self.in_module(ROOT, name),
                2 if self.modules.contains(segments[0].as_str()) => {
                    self.in_module(&segments[0], name)
                }
                3 if segments[0] == ROOT && self.modules.contains(segments[1].as_str()) => {
                    self.in_module(&segments[1], name)
                }
                _ => &[],
            }
        }

        /// Call resolution: as above, plus the fail-closed fallback that a bare
        /// name with no same-module definition means EVERY crate fn of that
        /// name. Zero matches is a closure, an `Fn` parameter or a foreign call.
        fn resolve(&self, module: &str, segments: &[String]) -> &[usize] {
            let found = self.resolve_qualified(module, segments);
            if !found.is_empty() || segments.len() != 1 {
                return found;
            }
            self.by_name.get(&segments[0]).map_or(&[], Vec::as_slice)
        }
    }

    // --- Receiver chains ----------------------------------------------------

    /// Which question a receiver-chain walk is asking.
    #[derive(Clone, Copy, PartialEq, Eq)]
    enum Chain {
        /// Is this expression a TABLE HANDLE — a chain of zero-argument calls
        /// reaching a classified accessor (or a bound alias), none of which
        /// turns the handle into rows or writes it?
        Handle,
        /// Does a write's receiver chain reach a classified accessor?
        Accessor,
        /// Is a write's receiver chain rooted in a bound handle alias, through
        /// `&` and parentheses only — a field base is a row, not a handle.
        Alias,
    }

    fn chain_table(
        expr: &Expr,
        mode: Chain,
        classified: &BTreeSet<String>,
        aliases: &BTreeMap<String, String>,
    ) -> Option<String> {
        let mut found: Option<String> = None;
        let mut cursor = expr;
        loop {
            match cursor {
                Expr::MethodCall(call) => {
                    let method = call.method.to_string();
                    match mode {
                        Chain::Handle => {
                            if !call.args.is_empty()
                                || ROW_METHODS.contains(&method.as_str())
                                || WRITE_VERBS.contains(&method.as_str())
                            {
                                return None;
                            }
                            if found.is_none() && classified.contains(method.as_str()) {
                                found = Some(method);
                            }
                        }
                        Chain::Accessor => {
                            if call.args.is_empty() && classified.contains(method.as_str()) {
                                return Some(method);
                            }
                        }
                        Chain::Alias => {}
                    }
                    cursor = &call.receiver;
                }
                Expr::Field(field) if mode != Chain::Alias => cursor = &field.base,
                Expr::Try(attempt) if mode != Chain::Alias => cursor = &attempt.expr,
                Expr::Reference(reference) => cursor = &reference.expr,
                Expr::Paren(paren) => cursor = &paren.expr,
                Expr::Path(path) => {
                    if mode != Chain::Accessor && found.is_none() {
                        if let Some(ident) = path.path.get_ident() {
                            found = aliases.get(&ident.to_string()).cloned();
                        }
                    }
                    return found;
                }
                _ => return found,
            }
        }
    }

    fn write_target(
        receiver: &Expr,
        classified: &BTreeSet<String>,
        aliases: &BTreeMap<String, String>,
    ) -> Option<String> {
        chain_table(receiver, Chain::Accessor, classified, aliases)
            .or_else(|| chain_table(receiver, Chain::Alias, classified, aliases))
    }

    // --- Handle aliases -----------------------------------------------------

    fn bare_binding(local: &syn::Local) -> Option<(&syn::Ident, &Expr)> {
        let Pat::Ident(binding) = &local.pat else {
            return None;
        };
        if binding.subpat.is_some() {
            return None;
        }
        let init = local.init.as_ref()?;
        Some((&binding.ident, &init.expr))
    }

    struct AliasScan<'s> {
        classified: &'s BTreeSet<String>,
        known: &'s BTreeMap<String, String>,
        found: BTreeMap<String, String>,
    }

    impl<'ast, 's> Visit<'ast> for AliasScan<'s> {
        fn visit_local(&mut self, local: &'ast syn::Local) {
            if let Some((ident, init)) = bare_binding(local) {
                if let Some(table) = chain_table(init, Chain::Handle, self.classified, self.known) {
                    self.found.insert(ident.to_string(), table);
                }
            }
            syn::visit::visit_local(self, local);
        }
    }

    fn collect_aliases(
        block: &syn::Block,
        classified: &BTreeSet<String>,
    ) -> BTreeMap<String, String> {
        let mut known: BTreeMap<String, String> = BTreeMap::new();
        loop {
            let found = {
                let mut scan = AliasScan {
                    classified,
                    known: &known,
                    found: BTreeMap::new(),
                };
                scan.visit_block(block);
                scan.found
            };
            let mut grew = false;
            for (name, table) in found {
                if let Entry::Vacant(slot) = known.entry(name) {
                    slot.insert(table);
                    grew = true;
                }
            }
            if !grew {
                return known;
            }
        }
    }

    // --- One pass per fn: writes, calls and refused body shapes -------------

    struct ScanCtx<'s> {
        classified: &'s BTreeSet<String>,
        aliases: &'s BTreeMap<String, String>,
        bindings: &'s BTreeSet<String>,
        resolver: &'s Resolver,
        module: &'s str,
        fn_name: &'s str,
    }

    #[derive(Default)]
    struct BodyFacts {
        writes: BTreeSet<String>,
        calls: BTreeSet<usize>,
        refusals: Vec<String>,
    }

    /// A table handle is only readable where the walker can SEE what it is: as
    /// a method receiver, or as the init of a plain `let`. Anywhere else — a
    /// tuple element, a call argument, a deferred assignment, a block tail — it
    /// escapes into a value the census cannot follow, so it is refused.
    struct BodyScan<'s> {
        ctx: &'s ScanCtx<'s>,
        facts: BodyFacts,
        sanctioned: BTreeSet<usize>,
        callees: BTreeSet<usize>,
    }

    fn node_id(expr: &Expr) -> usize {
        std::ptr::from_ref(expr) as usize
    }

    impl<'s> BodyScan<'s> {
        fn new(ctx: &'s ScanCtx<'s>) -> Self {
            BodyScan {
                ctx,
                facts: BodyFacts::default(),
                sanctioned: BTreeSet::new(),
                callees: BTreeSet::new(),
            }
        }

        fn refuse(&mut self, what: String) {
            self.facts.refusals.push(what);
        }

        /// Mark a sanctioned position, and the same expression through the `&`
        /// and parentheses that may wrap it.
        fn sanction(&mut self, expr: &Expr) {
            let mut cursor = expr;
            loop {
                self.sanctioned.insert(node_id(cursor));
                match cursor {
                    Expr::Reference(reference) => cursor = &reference.expr,
                    Expr::Paren(paren) => cursor = &paren.expr,
                    Expr::Group(group) => cursor = &group.expr,
                    _ => return,
                }
            }
        }
    }

    impl<'ast, 's> Visit<'ast> for BodyScan<'s> {
        fn visit_expr(&mut self, expr: &'ast Expr) {
            let id = node_id(expr);
            if !self.sanctioned.contains(&id)
                && chain_table(expr, Chain::Handle, self.ctx.classified, self.ctx.aliases).is_some()
            {
                let what = format!(
                    "unseeable table handle expression in fn {}",
                    self.ctx.fn_name
                );
                self.refuse(what);
            }
            if let Expr::Path(path) = expr {
                if !self.callees.contains(&id) {
                    let segments = path_segments(&path.path);
                    let shadowed = segments.len() == 1 && self.ctx.bindings.contains(&segments[0]);
                    if !shadowed
                        && !self
                            .ctx
                            .resolver
                            .resolve_qualified(self.ctx.module, &segments)
                            .is_empty()
                    {
                        let what = format!(
                            "fn-pointer reference to {} in fn {}",
                            path_tail(&path.path),
                            self.ctx.fn_name
                        );
                        self.refuse(what);
                    }
                }
            }
            syn::visit::visit_expr(self, expr);
        }

        fn visit_expr_method_call(&mut self, call: &'ast syn::ExprMethodCall) {
            let method = call.method.to_string();
            if WRITE_VERBS.contains(&method.as_str()) {
                if let Some(table) =
                    write_target(&call.receiver, self.ctx.classified, self.ctx.aliases)
                {
                    self.facts.writes.insert(table);
                }
            }
            self.sanction(&call.receiver);
            syn::visit::visit_expr_method_call(self, call);
        }

        fn visit_expr_call(&mut self, call: &'ast syn::ExprCall) {
            self.callees.insert(node_id(&call.func));
            if let Expr::Path(path) = &*call.func {
                let segments = path_segments(&path.path);
                let tail = path_tail(&path.path);
                let qualified = path.qself.is_some() || segments.len() >= 2;
                if qualified && WRITE_VERBS.contains(&tail.as_str()) {
                    let what = format!("ufcs write call {tail} in fn {}", self.ctx.fn_name);
                    self.refuse(what);
                } else if path.qself.is_none() && segments.len() > 3 && segments[0] == ROOT {
                    let what = format!(
                        "nested module call path to {tail} in fn {}",
                        self.ctx.fn_name
                    );
                    self.refuse(what);
                }
                if path.qself.is_none() {
                    for idx in self.ctx.resolver.resolve(self.ctx.module, &segments) {
                        self.facts.calls.insert(*idx);
                    }
                }
            }
            syn::visit::visit_expr_call(self, call);
        }

        fn visit_local(&mut self, local: &'ast syn::Local) {
            if let Some((_, init)) = bare_binding(local) {
                self.sanction(init);
            }
            syn::visit::visit_local(self, local);
        }

        fn visit_item_macro(&mut self, item_macro: &'ast syn::ItemMacro) {
            let what = format!(
                "{} inside fn {}",
                macro_refusal(item_macro),
                self.ctx.fn_name
            );
            self.refuse(what);
            syn::visit::visit_item_macro(self, item_macro);
        }

        fn visit_item_use(&mut self, item_use: &'ast syn::ItemUse) {
            if let Some(alias) = use_rename(&item_use.tree) {
                let what = format!(
                    "use as rename binding {alias} inside fn {}",
                    self.ctx.fn_name
                );
                self.refuse(what);
            }
            syn::visit::visit_item_use(self, item_use);
        }

        fn visit_item_extern_crate(&mut self, item_extern: &'ast syn::ItemExternCrate) {
            if let Some(alias) = extern_rename(item_extern) {
                let what = format!(
                    "extern crate use as rename binding {alias} inside fn {}",
                    self.ctx.fn_name
                );
                self.refuse(what);
            }
            syn::visit::visit_item_extern_crate(self, item_extern);
        }
    }

    /// One pass over a whole body, or over a single depth-0 statement when the
    /// caller only wants that statement's writes and calls.
    fn scan(block: &syn::Block, stmt: Option<&Stmt>, ctx: &ScanCtx) -> BodyFacts {
        let mut scan = BodyScan::new(ctx);
        match stmt {
            Some(one) => scan.visit_stmt(one),
            None => scan.visit_block(block),
        }
        scan.facts
    }

    // --- Gate shapes --------------------------------------------------------

    fn call_path(expr: &Expr) -> Option<&syn::ExprPath> {
        let Expr::Call(call) = expr else { return None };
        let Expr::Path(path) = &*call.func else {
            return None;
        };
        if path.qself.is_some() {
            return None;
        }
        Some(path)
    }

    fn wrapper_call(expr: &Expr) -> bool {
        let Some(path) = call_path(expr) else {
            return false;
        };
        let segments = path_segments(&path.path);
        segments.len() == 3
            && segments[0] == ROOT
            && segments[1] == GUARD_MODULE
            && GATE_WRAPPERS.contains(&segments[2].as_str())
    }

    /// Shape (b)'s condition is EXACTLY the pending-deletion call. A compound
    /// condition decides on something else as well, so the branch no longer
    /// means "pending deletion" and is not a gate.
    fn pending_call(expr: &Expr, module: &str) -> bool {
        let Some(path) = call_path(expr) else {
            return false;
        };
        let segments = path_segments(&path.path);
        let qualified = segments.len() == 3
            && segments[0] == ROOT
            && segments[1] == ACCOUNT_MODULE
            && segments[2] == PENDING_PREDICATE;
        let bare =
            segments.len() == 1 && segments[0] == PENDING_PREDICATE && module == ACCOUNT_MODULE;
        qualified || bare
    }

    /// A gate's branch must REFUSE. `return Ok(())` is a silent commit.
    fn refusing_return(stmt: Option<&Stmt>) -> bool {
        let Some(Stmt::Expr(Expr::Return(returned), _)) = stmt else {
            return false;
        };
        match &returned.expr {
            Some(expr) => call_path(expr).is_none_or(|path| path_tail(&path.path) != OK_VARIANT),
            None => true,
        }
    }

    /// The two gate shapes, at the reducer body's depth 0 and nowhere else.
    fn is_gate(stmt: &Stmt, module: &str) -> bool {
        match stmt {
            Stmt::Expr(Expr::Try(attempt), Some(_)) => wrapper_call(&attempt.expr),
            Stmt::Expr(Expr::If(branch), _) => {
                pending_call(&branch.cond, module)
                    && refusing_return(branch.then_branch.stmts.last())
            }
            _ => false,
        }
    }

    // --- The scheduler-identity guard ---------------------------------------

    fn zero_arg_method(expr: &Expr) -> Option<(String, String)> {
        let Expr::MethodCall(call) = expr else {
            return None;
        };
        if !call.args.is_empty() {
            return None;
        }
        let Expr::Path(path) = &*call.receiver else {
            return None;
        };
        let receiver = path.path.get_ident()?;
        Some((receiver.to_string(), call.method.to_string()))
    }

    /// The Scheduled exemption rests on "a player can never be the caller", so
    /// it is only earned by a reducer whose FIRST statement refuses one.
    fn opens_with_scheduler_guard(block: &syn::Block) -> bool {
        let Some(Stmt::Expr(Expr::If(branch), _)) = block.stmts.first() else {
            return false;
        };
        let Expr::Binary(comparison) = &*branch.cond else {
            return false;
        };
        if !matches!(comparison.op, syn::BinOp::Ne(_)) {
            return false;
        }
        let (Some(left), Some(right)) = (
            zero_arg_method(&comparison.left),
            zero_arg_method(&comparison.right),
        ) else {
            return false;
        };
        if left.0 != right.0 {
            return false;
        }
        let pair: BTreeSet<&str> = [left.1.as_str(), right.1.as_str()].into_iter().collect();
        let want: BTreeSet<&str> = [SENDER_METHOD, HOST_IDENTITY_METHOD].into_iter().collect();
        pair == want && refusing_return(branch.then_branch.stmts.last())
    }

    // --- The census ---------------------------------------------------------

    struct VerdictInput<'s> {
        idx: usize,
        entry: &'s FnBody,
        argument: Option<&'s str>,
        owners: &'s [&'s str],
        ctx: &'s ScanCtx<'s>,
        facts: &'s [BodyFacts],
        reachable: &'s [BTreeSet<String>],
    }

    impl Corpus {
        fn verdicts(
            &self,
            classified: &BTreeSet<String>,
            owners: &[&str],
        ) -> Result<BTreeMap<String, Verdict>, CensusError> {
            let resolver = Resolver::build(&self.fns, &self.module_set);
            let aliases: Vec<BTreeMap<String, String>> = self
                .fns
                .iter()
                .map(|entry| collect_aliases(&entry.block, classified))
                .collect();
            let contexts: Vec<ScanCtx> = self
                .fns
                .iter()
                .enumerate()
                .map(|(idx, entry)| ScanCtx {
                    classified,
                    aliases: &aliases[idx],
                    bindings: &entry.bindings,
                    resolver: &resolver,
                    module: &entry.module,
                    fn_name: &entry.name,
                })
                .collect();
            let mut facts: Vec<BodyFacts> = Vec::with_capacity(self.fns.len());
            for (idx, entry) in self.fns.iter().enumerate() {
                facts.push(scan(&entry.block, None, &contexts[idx]));
            }
            for (idx, entry) in self.fns.iter().enumerate() {
                if let Some(what) = facts[idx].refusals.first() {
                    return Err(shape(&entry.module, what.clone()));
                }
            }
            let reachable = transitive_writes(&facts);

            let mut verdicts = BTreeMap::new();
            for (idx, entry) in self.fns.iter().enumerate() {
                if entry.procedure {
                    let writes = reachable[idx].clone();
                    verdicts.insert(entry.name.clone(), Verdict::Procedure { writes });
                    continue;
                }
                let Some(argument) = &entry.reducer else {
                    continue;
                };
                let name = entry.name.as_str();
                let owned = owners.contains(&name);
                if self.scheduled.contains(name)
                    && !owned
                    && !reachable[idx].is_empty()
                    && !opens_with_scheduler_guard(&entry.block)
                {
                    let what = format!("scheduler guard missing from the scheduled reducer {name}");
                    return Err(shape(&entry.module, what));
                }
                let verdict = self.verdict_of(VerdictInput {
                    idx,
                    entry,
                    argument: argument.as_deref(),
                    owners,
                    ctx: &contexts[idx],
                    facts: &facts,
                    reachable: &reachable,
                });
                verdicts.insert(entry.name.clone(), verdict);
            }
            Ok(verdicts)
        }

        fn verdict_of(&self, input: VerdictInput) -> Verdict {
            let name = input.entry.name.as_str();
            if input.owners.contains(&name) {
                return Verdict::Owner;
            }
            if input
                .argument
                .is_some_and(|arg| LIFECYCLE_ARGS.contains(&arg))
            {
                return Verdict::Lifecycle;
            }
            if self.scheduled.contains(name) {
                return Verdict::Scheduled;
            }
            let writes = &input.reachable[input.idx];
            if writes.is_empty() {
                return Verdict::NoClassifiedWrites;
            }
            let stmts = &input.entry.block.stmts;
            let first_write_stmt = stmts
                .iter()
                .position(|stmt| {
                    let facts = scan(&input.entry.block, Some(stmt), input.ctx);
                    !facts.writes.is_empty()
                        || facts
                            .calls
                            .iter()
                            .any(|callee| !input.reachable[*callee].is_empty())
                })
                .unwrap_or(0);
            let gate_stmt = stmts
                .iter()
                .position(|stmt| is_gate(stmt, &input.entry.module));
            match gate_stmt {
                Some(gate) if gate < first_write_stmt => Verdict::Gated {
                    gate_stmt: gate,
                    first_write_stmt,
                },
                _ => Verdict::Ungated {
                    writes: writes.clone(),
                    first_write_stmt,
                    gate_stmt,
                    via: self.via_chain(input.idx, input.facts, input.reachable),
                },
            }
        }

        /// The resolved helper chain from a reducer to the first fn that writes
        /// a classified table itself. Empty when the reducer writes directly.
        fn via_chain(
            &self,
            start: usize,
            facts: &[BodyFacts],
            reachable: &[BTreeSet<String>],
        ) -> Vec<String> {
            if !facts[start].writes.is_empty() {
                return Vec::new();
            }
            let mut seen: BTreeSet<usize> = BTreeSet::new();
            seen.insert(start);
            let mut queue: VecDeque<(usize, Vec<String>)> = facts[start]
                .calls
                .iter()
                .map(|callee| (*callee, vec![self.fns[*callee].name.clone()]))
                .collect();
            while let Some((idx, chain)) = queue.pop_front() {
                if !seen.insert(idx) {
                    continue;
                }
                if !facts[idx].writes.is_empty() {
                    return chain;
                }
                if reachable[idx].is_empty() {
                    continue;
                }
                for callee in &facts[idx].calls {
                    let mut next = chain.clone();
                    next.push(self.fns[*callee].name.clone());
                    queue.push_back((*callee, next));
                }
            }
            Vec::new()
        }
    }

    /// Writes(f) = own writes ∪ writes of every crate fn f calls, as a fixpoint
    /// over sets so a call cycle terminates.
    fn transitive_writes(facts: &[BodyFacts]) -> Vec<BTreeSet<String>> {
        let mut reachable: Vec<BTreeSet<String>> =
            facts.iter().map(|entry| entry.writes.clone()).collect();
        loop {
            let mut grew = false;
            for idx in 0..facts.len() {
                let mut merged = reachable[idx].clone();
                for callee in &facts[idx].calls {
                    merged.extend(reachable[*callee].iter().cloned());
                }
                if merged.len() != reachable[idx].len() {
                    reachable[idx] = merged;
                    grew = true;
                }
            }
            if !grew {
                return reachable;
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Roster 1 — the declared exemptions
//
// Every reducer the census reports as UNGATED must appear here with a basis, and
// every row here must still be ungated: the comparison is exact in BOTH
// directions, never a count and never a floor. Paying the debt down is a
// conscious edit of this roster, and so is widening it.
//
// ---------------------------------------------------------------------------

const DELIBERATE_EXEMPTIONS: &[(&str, &str)] = &[
    // (i) acts on an already-open commitment, which PRV1-10 and ADR-0227 D5 keep
    // completable while a deletion is pending. Every one of these except
    // cancel_trade_session (which only deletes) reaches two
    // INSERT-IF-ABSENT helpers on the way out -- economy::grant_currency
    // (player_wallet) and evolution::check_and_evolve (pending_evolution_notice).
    // That is accepted under PRV1-10: during the grace window nothing has been
    // erased yet, so the update arm runs, and any row a helper does mint is swept
    // by the cascade at terminal time. The post-terminal case -- a battle still
    // Ongoing when step 6c reaches it -- is closed mechanically:
    // battle::anonymize_battles forces every still-Ongoing row terminal against
    // the erased side (a wild row is auto-fled) before tombstoning it,
    // so no erased identity is left a live battle to settle.
    //
    // bt-17 (BT17.1): the five 1v1 battle rows (submit_attack, swap_active, flee,
    // use_battle_item, submit_pvp_action) are gone with the reducers themselves (deleted):
    // a fn that does not exist has no verdict, so its row would be stale.
    (
        "cancel_trade_session",
        "unwinds an already-open trade session (PRV1-10, ADR-0227 D5) by deleting the session \
         row, its snapshot rows and its reaper schedule row; it inserts and updates nothing, \
         so it mints no row a deleting account could keep",
    ),
    (
        "cancel_challenge",
        "unwinds an already-open challenge (PRV1-10, ADR-0227 D5); on the way out it reaches \
         the insert-if-absent helpers economy::grant_currency and \
         evolution::check_and_evolve, whose minted rows the cascade sweeps",
    ),
    (
        "decline_challenge",
        "unwinds an already-open challenge (PRV1-10, ADR-0227 D5); on the way out it reaches \
         the insert-if-absent helpers economy::grant_currency and \
         evolution::check_and_evolve, whose minted rows the cascade sweeps",
    ),
    // (ii) a decline arm that unwinds a commitment BEFORE a stamp-aware accept gate
    // (ADR-0237). No reducer has this shape, so the class is EMPTY:
    // `confirm_trade_session` has no decline arm and runs its stamp-aware deletion
    // gate before any write. A reducer of this shape needs a row here with its
    // basis.
    //
    // (iii) operator-only surface, unreachable by a player caller.
    (
        "sync_content",
        "operator-only behind the module-owner identity guard; no player caller exists",
    ),
    (
        "set_world_access",
        "operator-only behind the world-owner guard (config.owner_identity, its first check); \
         it writes the world's admission rows, and no player caller exists",
    ),
    // (iv) the class stays EMPTY. A reducer that creates or mutates the caller's
    // assets without a gate fails this census until a deliberate roster row WITH
    // A BASIS is added -- never a silent new row.
    //
    // (v) acts ONLY on rows the caller already owns, minting nothing new. Open BY
    // DECISION (ADR-0254 keeps the evolution banner dismissable during grace),
    // not debt: ADR-0273 left it ungated on purpose.
    (
        "ack_evolution_notices",
        "acts only on the caller's own existing notice queue (find sender then update, never \
         an insert); ADR-0254 keeps the evolution banner dismissable during grace by decision, \
         not by omission",
    ),
];

// ---------------------------------------------------------------------------
// Roster 2 — the structural facts of the REAL crate
//
// The corpus is lib.rs plus every bare `mod x;` it declares, in declaration
// order; the two structural exemption sets are pinned EXACTLY so a new free ride
// is a conscious edit rather than a silent widening.
// ---------------------------------------------------------------------------

const EXPECTED_MODULES: &[&str] = &[
    "crate",
    "access",
    "account_checks",
    "accounts",
    "battle",
    "content",
    "content_cache",
    "economy",
    "evolution",
    "guards",
    "inventory",
    "marshal",
    "module_info",
    "monster_mgmt",
    "movement",
    "npc",
    "observability",
    "onboarding",
    "playtest",
    "privacy",
    "pvp",
    "raising",
    "ranking",
    "schema",
    "summary_reaper",
    "tactics",
    "tactics_settle",
    "taming",
    "trading_session",
    "world_binding",
    "dev_clock",
    "load_dev",
];

const EXPECTED_LIFECYCLE: &[&str] = &["init", "on_connect", "on_disconnect"];

const EXPECTED_SCHEDULED: &[&str] = &[
    "battle_challenge_reaper",
    "battle_gc",
    "battle_summary_reaper",
    "export_bundle_reaper",
    "guest_claim_reaper",
    "movement_tick",
    "mr_heartbeat",
    "playtest_reaper",
    "tactical_advance",
    "tactical_deadline_fire",
    "trade_session_reaper",
];

/// Every reducer that carries a depth-0 gate before its first write today. Pinned
/// as a SET in both directions: losing a gate is as much a regression as a new
/// ungated writer, and it is the half the exemption roster cannot see.
///
/// bt-17 (BT17.1): `start_battle`, `attempt_recruit` (client-callable 1v1 reducers, deleted)
/// and `start_wild_battle` (the dev-only 1v1 start, deleted) leave the set.
const EXPECTED_GATED: &[&str] = &[
    "accept_challenge",
    "advance_dialogue",
    "buy",
    "cancel_queue",
    "care",
    "challenge_pvp",
    "complete_guest_claim",
    "confirm_trade_session",
    "consume_crystalized_essence",
    "deploy_units",
    "dev_expire_tactical_window",
    "dev_place_in_load_zone",
    "dismiss_dialogue",
    "drop_world_binding",
    "enqueue_move",
    "essence_train",
    "evolve",
    "forfeit",
    "grant_bait",
    "heal_party",
    "join_game",
    "open_trade_session",
    "release_move",
    "request_data_export",
    "sell",
    "set_host_identity",
    "set_nickname",
    "set_party_slot",
    "set_profile_name",
    "set_trade_offer",
    "submit_queue",
    "talk",
    "train",
    "unbind_world_account",
];

/// Reducers that reach no classified write at all: the guest-claim start and the
/// owner's two world-list setters, which write only the `NotOwned` `world_name`,
/// `world_allowlist` and `host_check_schedule` tables.
const EXPECTED_NO_WRITES: &[&str] = &[
    "set_world_allowlist",
    "set_world_names",
    "start_guest_claim",
];

/// Vacuity floor for the manifest-derived classified set (the 45 tables the
/// manifest classifies other than `NotOwned`, `world_account` and `world_move`
/// among them): the set itself is derived in the test from
/// `DATA_LIFECYCLE_MANIFEST`, so this only refuses a manifest that shrank.
const CLASSIFIED_TABLE_FLOOR: usize = 45;

/// Reducer floor for the real corpus: the 60 reducer attributes it carries
/// (the five trade-session reducers, the four world-binding reducers and the
/// owner's host-identity reducer included), so the per-reducer verdict pin cannot
/// be satisfied by an engine that finds almost none of them.
const REDUCER_FLOOR: usize = 60;

// ---------------------------------------------------------------------------
// Pure comparison helpers (test-side, never part of the engine)
// ---------------------------------------------------------------------------

/// Compare the census's ungated set against the declared roster in BOTH
/// directions and reject duplicate or basis-less roster rows. The failure
/// message prints each unrostered reducer's write set and helper chain, so a
/// widening is visible in review (ADR-0258 D6: the roster pins WHICH reducers
/// are ungated, not WHAT they write).
fn roster_mismatch(report: &census::Report, roster: &[(&str, &str)]) -> Result<(), String> {
    let rostered: BTreeSet<&str> = roster.iter().map(|&(name, _)| name).collect();
    let duplicates: BTreeSet<&str> = roster
        .iter()
        .map(|&(name, _)| name)
        .filter(|n| roster.iter().filter(|&&(m, _)| m == *n).count() > 1)
        .collect();
    let blank_basis: BTreeSet<&str> = roster
        .iter()
        .filter(|&&(_, basis)| basis.trim().is_empty())
        .map(|&(name, _)| name)
        .collect();
    let ungated = report.ungated();
    let unrostered: Vec<&str> = ungated
        .iter()
        .copied()
        .filter(|n| !rostered.contains(n))
        .collect();
    let stale: Vec<&str> = rostered
        .iter()
        .copied()
        .filter(|n| !ungated.contains(n))
        .collect();
    if duplicates.is_empty() && blank_basis.is_empty() && unrostered.is_empty() && stale.is_empty()
    {
        return Ok(());
    }
    let mut msg = String::from("the deletion-gate census does not match DELIBERATE_EXEMPTIONS");
    if !duplicates.is_empty() {
        msg.push_str(&format!("\n  duplicate roster rows: {duplicates:?}"));
    }
    if !blank_basis.is_empty() {
        msg.push_str(&format!(
            "\n  roster rows with an empty basis: {blank_basis:?}"
        ));
    }
    for name in &unrostered {
        msg.push_str(&format!(
            "\n  UNGATED and unrostered: {name} -- {}",
            describe_verdict(report, name)
        ));
    }
    for name in &stale {
        msg.push_str(&format!(
            "\n  rostered but no longer ungated: {name} -- {}",
            describe_verdict(report, name)
        ));
    }
    Err(msg)
}

/// One reducer's verdict rendered for the roster-failure message.
fn describe_verdict(report: &census::Report, name: &str) -> String {
    match report.verdicts.get(name) {
        Some(census::Verdict::Ungated {
            writes,
            first_write_stmt,
            gate_stmt,
            via,
        }) => {
            let writes: Vec<&str> = writes.iter().map(String::as_str).collect();
            let via: Vec<&str> = via.iter().map(String::as_str).collect();
            format!(
                "writes {writes:?}, first write-reaching statement {first_write_stmt}, \
                 gate statement {gate_stmt:?}, reached via {via:?}"
            )
        }
        Some(other) => format!("{other:?}"),
        None => String::from("no verdict at all"),
    }
}

fn classified_of(names: &[&'static str]) -> BTreeSet<&'static str> {
    names.iter().copied().collect()
}

fn census_of(sources: Vec<(String, String)>, classified: &[&'static str]) -> census::Report {
    let classified = classified_of(classified);
    census::census(&sources, &classified, game_core::STATE_TRANSITION_OWNERS)
        .unwrap_or_else(|e| panic!("the synthetic corpus must census cleanly, got {e:?}"))
}

fn census_one(module: &str, source: String, classified: &[&'static str]) -> census::Report {
    census_of(vec![(module.to_string(), source)], classified)
}

fn verdict_of<'a>(report: &'a census::Report, name: &str) -> &'a census::Verdict {
    report
        .verdicts
        .get(name)
        .unwrap_or_else(|| panic!("every reducer needs a verdict; none for {name}"))
}

/// Assert `name` is ungated with exactly `writes` and `gate_stmt`, and hand back
/// its first write-reaching statement index for the caller to pin.
fn assert_ungated(
    report: &census::Report,
    name: &str,
    writes: &[&str],
    gate_stmt: Option<usize>,
) -> usize {
    match verdict_of(report, name) {
        census::Verdict::Ungated {
            writes: got,
            first_write_stmt,
            gate_stmt: got_gate,
            via: _,
        } => {
            let want: BTreeSet<String> = writes.iter().map(|w| (*w).to_string()).collect();
            assert_eq!(got, &want, "ungated write set for {name}");
            assert_eq!(*got_gate, gate_stmt, "recorded gate statement for {name}");
            *first_write_stmt
        }
        other => panic!("{name} must be ungated, got {other:?}"),
    }
}

const CTX_DB: &str = "ctx.db.";
const REDUCER_CTX: &str = "ctx: &ReducerContext";
const OK_TAIL: &str = "Ok(())";

/// The qualified reducer-attribute head. Spelled ONCE here; the real-crate test
/// counts reducers with this needle.
const REDUCER_ATTR_HEAD: &str = "#[spacetimedb::reducer";

/// The qualified procedure attribute, spelled once: the real-crate test counts procedures
/// with it and the fixtures declare them with it.
const PROCEDURE_ATTR_HEAD: &str = "#[spacetimedb::procedure";

/// One procedure: `name(ctx: &mut ProcedureContext) -> Result<(), String>` over `body`.
fn fixture_procedure(name: &str, body: &[String]) -> String {
    let mut out = format!("{PROCEDURE_ATTR_HEAD}]\n");
    out.push_str(&format!(
        "pub fn {name}(ctx: &mut ProcedureContext) -> Result<(), String> {{\n"
    ));
    for stmt in body {
        out.push_str("    ");
        out.push_str(stmt);
        out.push('\n');
    }
    out.push_str("}\n\n");
    out
}

/// A write through a transaction's context: `tx.db.<accessor>().<verb>(row);`.
fn fixture_tx_write_stmt(accessor: &str, verb: &str) -> String {
    format!("tx.db.{accessor}().{verb}(row);")
}

fn fixture_reducer_attr(arg: &str) -> String {
    if arg.is_empty() {
        format!("{REDUCER_ATTR_HEAD}]")
    } else {
        format!("{REDUCER_ATTR_HEAD}({arg})]")
    }
}

fn fixture_table_attr(accessor: &str, extra: &str) -> String {
    let head = "#[spacetimedb::table(accessor = ";
    if extra.is_empty() {
        format!("{head}{accessor})]")
    } else {
        format!("{head}{accessor}, {extra})]")
    }
}

fn fixture_table_item(accessor: &str, extra: &str, type_name: &str) -> String {
    format!(
        "{}\npub struct {type_name} {{\n    pub id: u64,\n}}\n\n",
        fixture_table_attr(accessor, extra)
    )
}

fn fixture_handle(accessor: &str) -> String {
    format!("{CTX_DB}{accessor}()")
}

fn fixture_method(receiver: &str, name: &str, args: &str) -> String {
    format!("{receiver}.{name}({args})")
}

fn fixture_write_stmt(accessor: &str, verb: &str) -> String {
    format!(
        "{};",
        fixture_method(&fixture_handle(accessor), verb, "row")
    )
}

fn fixture_reducer(attr: &str, name: &str, extra_params: &str, body: &[String]) -> String {
    let mut out = String::from(attr);
    out.push('\n');
    out.push_str(&format!(
        "pub fn {name}({REDUCER_CTX}{extra_params}) -> Result<(), String> {{\n"
    ));
    for stmt in body {
        out.push_str("    ");
        out.push_str(stmt);
        out.push('\n');
    }
    out.push_str("}\n\n");
    out
}

const SYNTH_UNGATED: &str = "synth_ungated_writer";

/// THE mandated tooth's payload: one table and one reducer that writes it with
/// no gate anywhere in the body.
fn fixture_synthetic_ungated_module() -> String {
    let mut src = fixture_table_item("monster", "", "SynthMonster");
    src.push_str(&fixture_reducer(
        &fixture_reducer_attr(""),
        SYNTH_UNGATED,
        "",
        &[
            fixture_write_stmt("monster", "insert"),
            String::from(OK_TAIL),
        ],
    ));
    src
}

// ---------------------------------------------------------------------------
// The gating tests
// ---------------------------------------------------------------------------

#[test]
fn rb45_synthetic_ungated_reducer_is_flagged() {
    let synthetic = fixture_synthetic_ungated_module();

    let alone = census_one("synth", synthetic.clone(), &["monster"]);
    let first_write = assert_ungated(&alone, SYNTH_UNGATED, &["monster"], None);
    assert_eq!(
        first_write, 0,
        "the unguarded insert is statement 0 of the body"
    );

    let classified = census::classified_tables();
    let owners = game_core::STATE_TRANSITION_OWNERS;

    let mut injected_sources = census::real_sources().expect("real_sources must read the crate");
    injected_sources.push((String::from("synth"), synthetic));
    // Parsed once: the real corpus is the injected one minus its last (synthetic) file.
    let injected_files = census::parse_sources(&injected_sources).expect("the corpus must parse");
    let injected = census::census_parsed(&injected_files, &classified, owners)
        .expect("the real corpus plus one synthetic module must census cleanly");
    let failure = roster_mismatch(&injected, DELIBERATE_EXEMPTIONS)
        .expect_err("an injected ungated writer must fail the roster comparison");
    assert!(
        failure.contains(SYNTH_UNGATED),
        "the roster failure must name the offending reducer, got: {failure}"
    );

    let real_files = &injected_files[..injected_files.len() - 1];
    let real = census::census_parsed(real_files, &classified, owners)
        .expect("the real corpus must census cleanly");
    if let Err(msg) = roster_mismatch(&real, DELIBERATE_EXEMPTIONS) {
        panic!("{msg}");
    }
}

/// rb-45 roster census over the real crate. bt-16 (BT16.1): the two dev-gated tactical starts
/// (`dev_start_tactical_pvp`, `dev_start_tactical_wild`) are deleted, so the pinned gated SET no
/// longer names them — while either reducer still exists the both-direction set comparison fails.
///
/// kills: a dev tactical start reducer left in tactics.rs (cfg-gated or not).
#[test]
fn real_crate_matches_the_reducer_rosters_with_no_dev_tactical_start_bt16_1() {
    let derived: BTreeSet<&str> = crate::schema::DATA_LIFECYCLE_MANIFEST
        .iter()
        .filter(|entry| !matches!(entry.policy, crate::schema::DeletionPolicy::NotOwned))
        .map(|entry| entry.table)
        .collect();
    assert!(
        derived.len() >= CLASSIFIED_TABLE_FLOOR,
        "the manifest classifies {} tables, below the rb-45 floor",
        derived.len()
    );
    let classified = census::classified_tables();
    assert_eq!(
        classified, derived,
        "the classified set IS the manifest minus NotOwned"
    );
    for table in ["monster", "battle"] {
        assert!(classified.contains(table), "{table} is manifest-classified");
    }
    assert!(
        !classified.contains("config"),
        "a not-owned table is out of scope"
    );

    let owners = game_core::STATE_TRANSITION_OWNERS;
    let sources = census::real_sources().expect("real_sources must read the crate");
    let report =
        census::census(&sources, &classified, owners).expect("the real corpus must census cleanly");

    let attrs_with = |head: &str| -> usize {
        sources
            .iter()
            .map(|(_, source)| {
                source
                    .lines()
                    .filter(|line| line.trim_start().starts_with(head))
                    .count()
            })
            .sum()
    };
    let want_n = attrs_with(REDUCER_ATTR_HEAD);
    assert!(
        want_n >= REDUCER_FLOOR,
        "the corpus carries {want_n} reducer attributes, below the rb-45 floor"
    );
    let procedures_n = attrs_with(PROCEDURE_ATTR_HEAD);
    assert_eq!(
        procedures_n, 4,
        "the corpus carries the four procedure attributes"
    );
    assert_eq!(
        report.verdicts.len(),
        want_n + procedures_n,
        "every reducer and procedure attribute in the corpus gets exactly one verdict"
    );

    if let Err(msg) = roster_mismatch(&report, DELIBERATE_EXEMPTIONS) {
        panic!("{msg}");
    }

    let lifecycle: BTreeSet<&str> = EXPECTED_LIFECYCLE.iter().copied().collect();
    assert_eq!(
        report.names_with(|v| matches!(v, census::Verdict::Lifecycle)),
        lifecycle,
        "the lifecycle exemption set is pinned exactly"
    );

    let scheduled: BTreeSet<&str> = EXPECTED_SCHEDULED.iter().copied().collect();
    assert_eq!(
        report.names_with(|v| matches!(v, census::Verdict::Scheduled)),
        scheduled,
        "the scheduled exemption set is pinned exactly"
    );

    let owner_set: BTreeSet<&str> = owners.iter().copied().collect();
    assert_eq!(
        report.names_with(|v| matches!(v, census::Verdict::Owner)),
        owner_set,
        "every owner is a real reducer and nothing else is exempt as one"
    );

    let gated: BTreeSet<&str> = EXPECTED_GATED.iter().copied().collect();
    assert_eq!(
        report.names_with(|v| matches!(v, census::Verdict::Gated { .. })),
        gated,
        "the gated set is pinned exactly, so losing a gate fails CI too"
    );

    let no_writes: BTreeSet<&str> = EXPECTED_NO_WRITES.iter().copied().collect();
    assert_eq!(
        report.names_with(|v| matches!(v, census::Verdict::NoClassifiedWrites)),
        no_writes,
        "only these reducers reach no classified write at all"
    );

    assert_eq!(
        report.modules.first().map(String::as_str),
        Some("crate"),
        "lib.rs is the first corpus entry"
    );
    let modules: Vec<&str> = report.modules.iter().map(String::as_str).collect();
    assert_eq!(
        modules,
        EXPECTED_MODULES.to_vec(),
        "the corpus is lib.rs plus its bare mods"
    );

    // bt-17 (BT17.1): the `start_wild_battle` arm leaves with the deleted dev-only 1v1 start
    // (a one-element loop would trip clippy's single_element_loop, so the one name is direct).
    assert!(
        matches!(
            verdict_of(&report, "grant_bait"),
            census::Verdict::Gated { .. }
        ),
        "grant_bait is gated today and is scanned even though its cfg hides it"
    );

    for &(name, _basis) in DELIBERATE_EXEMPTIONS {
        assert!(
            report.verdicts.contains_key(name),
            "roster row {name} names a reducer that no longer exists"
        );
    }
}

// ---------------------------------------------------------------------------
// Procedures: declared only in `account_checks`, each with the classified tables
// its body reaches.
// ---------------------------------------------------------------------------

const SYNTH_PROCEDURE: &str = "rogue_check";

/// A procedure declared in a module other than `account_checks` is refused by the census
/// with the module and the procedure named, and the same procedure in `account_checks` is
/// accepted.
///
/// kills: a procedure accepted in any module; a procedure refused everywhere.
#[test]
fn a_procedure_outside_account_checks_is_refused_by_the_census_lpw23_9() {
    let mut src = fixture_table_item("monster", "", "SynthMonster");
    src.push_str(&fixture_procedure(
        SYNTH_PROCEDURE,
        &[String::from(OK_TAIL)],
    ));
    let classified = classified_of(&["monster"]);
    let owners = game_core::STATE_TRANSITION_OWNERS;
    let got = census::census(&[(String::from("synth"), src.clone())], &classified, owners);
    assert_eq!(
        got.map(|r| r.verdicts),
        Err(census::CensusError::UnsupportedShape {
            module: String::from("synth"),
            what: format!("procedure attribute on {SYNTH_PROCEDURE} outside account_checks"),
        })
    );
    let accepted = census_one("account_checks", src, &["monster"]);
    assert_eq!(
        verdict_of(&accepted, SYNTH_PROCEDURE),
        &census::Verdict::Procedure {
            writes: BTreeSet::new()
        },
        "the same procedure in account_checks is accepted"
    );
}

/// In `account_checks`, a procedure's verdict holds every classified table its body
/// reaches: a write in its own body, one inside a `try_with_tx` closure, one inside a
/// `with_tx` closure through a helper in another module; a write to a table outside the
/// classified set is not listed, and a procedure that writes none has an empty set.
///
/// kills: closures not walked; helpers not followed across modules; the classified filter
/// dropped; one procedure's writes credited to another.
#[test]
fn a_procedures_verdict_holds_every_classified_table_its_body_reaches_lpw23_9() {
    let mut checks = String::new();
    for (accessor, type_name) in [
        ("monster", "SynthMonster"),
        ("battle", "SynthBattle"),
        ("inventory", "SynthInventory"),
        ("config", "SynthConfig"),
    ] {
        checks.push_str(&fixture_table_item(accessor, "", type_name));
    }
    checks.push_str(&fixture_procedure(
        "direct_writer",
        &[
            fixture_write_stmt("monster", "insert"),
            String::from(OK_TAIL),
        ],
    ));
    checks.push_str(&fixture_procedure(
        "closure_writer",
        &[
            format!(
                "ctx.try_with_tx(|tx| {{ {} {} Ok::<(), String>(()) }})?;",
                fixture_tx_write_stmt("battle", "delete"),
                fixture_tx_write_stmt("config", "update"),
            ),
            String::from(OK_TAIL),
        ],
    ));
    checks.push_str(&fixture_procedure(
        "helper_writer",
        &[
            String::from("ctx.with_tx(|tx| crate::other::write_inventory(tx));"),
            String::from(OK_TAIL),
        ],
    ));
    checks.push_str(&fixture_procedure(
        "unclassified_writer",
        &[
            String::from("ctx.with_tx(|tx| { tx.db.config().insert(row); });"),
            String::from(OK_TAIL),
        ],
    ));
    let other = format!(
        "pub(crate) fn write_inventory({REDUCER_CTX}) {{\n    {}\n}}\n",
        fixture_write_stmt("inventory", "insert")
    );
    let report = census_of(
        vec![
            (String::from("account_checks"), checks),
            (String::from("other"), other),
        ],
        &["monster", "battle", "inventory"],
    );
    let writes = |tables: &[&str]| census::Verdict::Procedure {
        writes: tables.iter().map(|t| (*t).to_string()).collect(),
    };
    assert_eq!(verdict_of(&report, "direct_writer"), &writes(&["monster"]));
    assert_eq!(verdict_of(&report, "closure_writer"), &writes(&["battle"]));
    assert_eq!(
        verdict_of(&report, "helper_writer"),
        &writes(&["inventory"])
    );
    assert_eq!(verdict_of(&report, "unclassified_writer"), &writes(&[]));
}

/// Over the real crate with every manifest table classified: the procedures are exactly
/// `check_account`, `check_account_for`, `recheck_account` and `host_account_check`. The first
/// two write `world_account`, `world_check_budget` and `world_allowlist`, the answer's
/// `world_egress`, the redeem's own `world_move` and `recheck_schedule`, the source's withdrawn
/// admission (`access::withdraw_admission`: `world_admission`, so a move admits nobody), and
/// every table the character move reaches; the re-check writes exactly `world_account`,
/// `world_allowlist` and `world_egress`; the host's own check writes exactly those three and
/// `host_check_schedule`.
///
/// The move's tables, per callee of `accounts::move_character`, each followed through every
/// crate fn it calls:
/// - `pvp::erase_pvp_rows`: `battle_challenge`; `disarm_challenge_reaper`:
///   `battle_challenge_reaper_schedule`.
/// - `monster_mgmt::rekey_monsters` -> `update_monster_synced`: `monster`, `monster_pub`;
///   `trading_session::cancel_sessions_listing` -> `delete_session` (`trade_session_reaper_schedule`)
///   -> `delete_session_rows` (`trade_session`) -> `delete_snapshots` (`trade_session_snapshot`);
///   `battle::refresh_lead_level`: `player`.
/// - `evolution::rekey_evolution_notices`: `pending_evolution_notice`.
/// - `inventory::rekey_inventory`: `inventory`.
/// - `npc::rekey_npc_state`: `player_quest`, `player_dialogue_state`; `npc::erase_npc_state`:
///   those two and `player_conversation`.
/// - `raising::rekey_heal_cooldown`: `heal_cooldown`.
/// - `economy::rekey_wallet` -> `grant_currency`, and `economy::erase_wallet`: `player_wallet`.
/// - `ranking::move_profile`: `profile`; `refresh_leaderboard_top`: `leaderboard_top`.
/// - `schema::rekey_formation`: `player_formation`.
/// - `movement::move_position`: `character`, `move_intent`, `player`; `save_last_position`:
///   `last_position`; `publish_leave`: `move_event`.
/// - `movement::rekey_encounter_budget`: `encounter_budget`.
/// - `onboarding::rekey_handle`: `player_handle`.
/// - `privacy::purge_export_bundles`: `export_bundle`; `ensure_export_bundle_reaper` ->
///   `arm_export_bundle_reaper`: `export_bundle_reaper_schedule`.
///
/// kills: a procedure declared anywhere else or under another name; a procedure writing a
/// table outside its named set; the budget charged by the re-check or the host's check; a
/// check that stores no answered address; a host's check that never stamps its schedule row,
/// or that writes `recheck_schedule`; a redeem that moves no character, or moves it through a
/// primitive reaching a table the move must not write.
#[test]
fn the_real_crates_procedures_and_their_writes_are_pinned_lpw23_9() {
    let every_table: BTreeSet<&str> = crate::schema::DATA_LIFECYCLE_MANIFEST
        .iter()
        .map(|entry| entry.table)
        .collect();
    for table in [
        "world_account",
        "world_check_budget",
        "world_allowlist",
        "recheck_schedule",
        "world_move",
        "world_admission",
        "world_egress",
        "host_check_schedule",
    ] {
        assert!(
            every_table.contains(table),
            "fixture: {table} is in the manifest"
        );
    }
    let sources = census::real_sources().expect("real_sources must read the crate");
    let report = census::census(&sources, &every_table, game_core::STATE_TRANSITION_OWNERS)
        .expect("the real corpus must census cleanly with every manifest table classified");
    let procedures = report.names_with(|v| matches!(v, census::Verdict::Procedure { .. }));
    assert_eq!(
        procedures,
        [
            "check_account",
            "check_account_for",
            "recheck_account",
            "host_account_check",
        ]
        .into_iter()
        .collect::<BTreeSet<&str>>(),
        "the procedure roster"
    );
    let writes = |tables: &[&str]| census::Verdict::Procedure {
        writes: tables.iter().map(|t| (*t).to_string()).collect(),
    };
    let first_contact = writes(&[
        "world_account",
        "world_allowlist",
        "world_check_budget",
        // The answer's address.
        "world_egress",
        // The redeem: the source's move record, its disarmed re-check and its withdrawn
        // admission.
        "world_move",
        "recheck_schedule",
        "world_admission",
        // The character move.
        "battle_challenge",
        "battle_challenge_reaper_schedule",
        "monster",
        "monster_pub",
        "trade_session",
        "trade_session_snapshot",
        "trade_session_reaper_schedule",
        "player",
        "pending_evolution_notice",
        "inventory",
        "player_quest",
        "player_dialogue_state",
        "player_conversation",
        "heal_cooldown",
        "player_wallet",
        "profile",
        "leaderboard_top",
        "player_formation",
        "character",
        "move_intent",
        "move_event",
        "last_position",
        "encounter_budget",
        "player_handle",
        "export_bundle",
        "export_bundle_reaper_schedule",
    ]);
    assert_eq!(verdict_of(&report, "check_account"), &first_contact);
    assert_eq!(verdict_of(&report, "check_account_for"), &first_contact);
    assert_eq!(
        verdict_of(&report, "recheck_account"),
        &writes(&["world_account", "world_allowlist", "world_egress"])
    );
    assert_eq!(
        verdict_of(&report, "host_account_check"),
        &writes(&[
            "world_account",
            "world_allowlist",
            "world_egress",
            "host_check_schedule",
        ])
    );
}

// ---------------------------------------------------------------------------
// Trade-session privacy, read from the GENERATED module definition
// (the artifact the host consumes) and through the shipped view entry point.
// ---------------------------------------------------------------------------

/// The trade-session tables and their one read path.
const TS2_SESSION_TABLES: [&str; 3] = [
    "trade_session",
    "trade_session_snapshot",
    "trade_session_reaper_schedule",
];
const TS2_SESSION_VIEW: &str = "my_trade_session";

/// The row a view serves, from its generated return type (`Vec<T>` or the
/// `some` arm of an `Option<T>`): the typespace ref of `T` when it is one, and
/// `T`'s column names in order.
fn ts2_view_row(
    ts: &spacetimedb::sats::Typespace,
    ret: &spacetimedb::sats::AlgebraicType,
    view: &str,
) -> (Option<spacetimedb::sats::AlgebraicTypeRef>, Vec<String>) {
    use spacetimedb::sats::AlgebraicType;
    let resolve = |ty: &AlgebraicType| -> AlgebraicType {
        match ty {
            AlgebraicType::Ref(r) => ts[*r].clone(),
            other => other.clone(),
        }
    };
    let elem: AlgebraicType = match resolve(ret) {
        AlgebraicType::Array(a) => {
            let e: &AlgebraicType = &a.elem_ty;
            e.clone()
        }
        AlgebraicType::Sum(s) => {
            let Some(some) = s
                .variants
                .iter()
                .find(|v| v.name.as_deref() == Some("some"))
            else {
                panic!("[ts2/view-return-shape] `{view}` returns a sum with no `some` arm")
            };
            some.algebraic_type.clone()
        }
        other => panic!(
            "[ts2/view-return-shape] `{view}` returns {other:?}: neither Vec<T> nor Option<T>"
        ),
    };
    let row_ref = match &elem {
        AlgebraicType::Ref(r) => Some(*r),
        _ => None,
    };
    let AlgebraicType::Product(p) = resolve(&elem) else {
        panic!("[ts2/view-return-shape] `{view}`'s row type is not a product")
    };
    let columns = p
        .elements
        .iter()
        .map(|e| e.name.as_deref().unwrap_or("").to_string())
        .collect();
    (row_ref, columns)
}

/// In the generated module definition the three trade-session
/// tables are PRIVATE, and the only view over session data is
/// `my_trade_session`: public, caller-scoped, parameterless, serving exactly
/// the `trade_session` row. No view is named for, or serves the row of, the
/// snapshot table or the schedule table — whether by the table's own row type
/// or by a look-alike row carrying its key columns.
///
/// Kills: `public` on `trade_session` (every client would receive every
/// session) or on `trade_session_snapshot` (every offered monster's hidden
/// genes); a view over the snapshot or schedule table; a second view over
/// session rows; `my_trade_session` taking a parameter (a caller-chosen
/// participant is a leak) or anonymous (it cannot know its caller); the view
/// re-typed to serve another row.
#[test]
fn ts2_privacy_session_tables_are_private() {
    use spacetimedb::spacetimedb_lib::db::raw_def::v9::TableAccess;
    let fx = crate::native_host_tests::fixture();
    let def = fx.module_def();
    let tables = def.tables().unwrap_or_else(|| {
        panic!("[ts2/describe-tables] the generated module def carries no Tables section")
    });
    let ts = def.typespace().unwrap_or_else(|| {
        panic!("[ts2/describe-typespace] the generated module def carries no typespace")
    });
    let mut row_refs = Vec::new();
    for name in TS2_SESSION_TABLES {
        let Some(t) = tables.iter().find(|t| &*t.source_name == name) else {
            panic!("[ts2/table-missing] `{name}` is not a table of the generated module def")
        };
        assert_eq!(
            t.table_access,
            TableAccess::Private,
            "[ts2/table-private] `{name}` must be PRIVATE: sessions are read only through \
             `{TS2_SESSION_VIEW}` by their two participants, and snapshots and schedules by no \
             client at all"
        );
        row_refs.push((name, t.product_type_ref));
    }
    let session_ref = row_refs[0].1;

    let views = def.views().unwrap_or_else(|| {
        panic!("[ts2/describe-views] the generated module def carries no Views section")
    });
    let mut over_sessions: Vec<String> = Vec::new();
    for v in views {
        let name = v.source_name.to_string();
        for banned in ["snapshot", "schedule"] {
            assert!(
                !name.contains(banned),
                "[ts2/no-child-view] `{name}` names `{banned}`: the session snapshot and \
                 schedule tables have no view"
            );
        }
        let (row_ref, columns) = ts2_view_row(ts, &v.return_type, &name);
        for (table, table_ref) in &row_refs[1..] {
            assert_ne!(
                row_ref,
                Some(*table_ref),
                "[ts2/no-child-view] `{name}` serves `{table}` rows"
            );
        }
        let has = |col: &str| columns.iter().any(|c| c == col);
        assert!(
            !has("snapshot_id"),
            "[ts2/no-child-view] `{name}` serves a snapshot-shaped row: {columns:?}"
        );
        assert!(
            !(has("scheduled_at") && has("session_id")),
            "[ts2/no-child-view] `{name}` serves a session-schedule-shaped row: {columns:?}"
        );
        if row_ref == Some(session_ref) || has("session_id") {
            over_sessions.push(name);
        }
    }
    assert_eq!(
        over_sessions,
        [TS2_SESSION_VIEW],
        "[ts2/one-session-view] the only view over trade-session data"
    );

    let Some(v) = views.iter().find(|v| &*v.source_name == TS2_SESSION_VIEW) else {
        panic!("[ts2/view-missing] `{TS2_SESSION_VIEW}`")
    };
    assert!(
        v.is_public,
        "[ts2/view-public] `{TS2_SESSION_VIEW}` is public"
    );
    assert!(
        !v.is_anonymous,
        "[ts2/view-caller-scoped] `{TS2_SESSION_VIEW}` must know its caller (ViewContext)"
    );
    assert!(
        v.params.elements.is_empty(),
        "[ts2/view-no-params] `{TS2_SESSION_VIEW}` takes parameters — a caller-chosen \
         participant is a leak"
    );
    let (row_ref, columns) = ts2_view_row(ts, &v.return_type, TS2_SESSION_VIEW);
    assert_eq!(
        row_ref,
        Some(session_ref),
        "[ts2/view-row] `{TS2_SESSION_VIEW}` serves exactly the `trade_session` row"
    );
    assert_eq!(
        columns,
        [
            "session_id",
            "opener",
            "partner",
            "opener_offer",
            "partner_offer",
            "opener_confirmed",
            "partner_confirmed",
            "revision",
            "created_at_ms",
        ],
        "[ts2/view-row] `{TS2_SESSION_VIEW}`'s row columns, in order"
    );
}

/// Through the SHIPPED view entry point, `my_trade_session` returns
/// to each caller exactly the sessions it opened or was opened with, each
/// once, full row values, and nothing to a stranger. Sessions: 8001 A→B,
/// 8002 C→A, 8003 C→D (each row's offers, revision and stamp differ).
///
/// Kills: an empty body; one arm only (the opener arm drops 8002
/// for A and every session for B and D; the partner arm drops 8001 for A and
/// every session for C); an arm keyed on the wrong column; a view serving
/// every session (a full-table scan of a private table — the host refuses
/// it, and a stranger would see all three); the two arms chained with a
/// filter that drops a caller's own rows.
#[test]
fn ts2_privacy_my_trade_session_shows_only_the_two_participants() {
    use crate::schema::TradeSession;
    use spacetimedb::sats::bsatn;
    use spacetimedb::Identity;

    let fx = crate::native_host_tests::fixture();
    let view_id = {
        let def = fx.module_def();
        let views = def.views().unwrap_or_else(|| {
            panic!("[ts2/describe-views] the generated module def carries no Views section")
        });
        let Some(v) = views.iter().find(|v| &*v.source_name == TS2_SESSION_VIEW) else {
            panic!(
                "[ts2/view-missing] `{TS2_SESSION_VIEW}` is not a view of the generated module \
                 def, so the runtime cannot serve it"
            )
        };
        usize::try_from(v.index).expect("a view index fits a usize")
    };

    let sessions = fx.table::<TradeSession>("trade_session", "opener", |r| r.opener);
    let _ = fx.table::<TradeSession>("trade_session", "partner", |r| r.partner);
    let id = |b: u8| Identity::from_byte_array([b; 32]);
    let (a, b, c, d, e) = (id(0xE1), id(0xE2), id(0xE3), id(0xE4), id(0xE5));
    let row = |session_id: u64, opener: Identity, partner: Identity| {
        let opener_offer = game_core::trading::TradeSessionOffer {
            currency: session_id,
            ..Default::default()
        };
        let partner_offer = game_core::trading::TradeSessionOffer {
            monster_ids: vec![session_id * 10],
            ..Default::default()
        };
        TradeSession {
            session_id,
            opener,
            partner,
            opener_offer,
            partner_offer,
            opener_confirmed: session_id.is_multiple_of(2),
            partner_confirmed: false,
            revision: session_id - 8000,
            created_at_ms: 1_700_000_000_000 + session_id as i64,
        }
    };
    let s1 = row(8001, a, b);
    let s2 = row(8002, c, a);
    let s3 = row(8003, c, d);
    for s in [&s1, &s2, &s3] {
        sessions.seed(s);
    }

    let encs = |rows: &[TradeSession]| -> Vec<Vec<u8>> {
        let mut out: Vec<Vec<u8>> = rows
            .iter()
            .map(|r| bsatn::to_vec(r).expect("a row always BSATN-encodes"))
            .collect();
        out.sort();
        out
    };
    let cases: [(&str, Identity, Vec<TradeSession>); 5] = [
        (
            "A (opener of 8001, partner of 8002)",
            a,
            vec![s1.clone(), s2.clone()],
        ),
        ("B (partner of 8001)", b, vec![s1.clone()]),
        (
            "C (opener of 8002 and 8003)",
            c,
            vec![s2.clone(), s3.clone()],
        ),
        ("D (partner of 8003)", d, vec![s3.clone()]),
        ("E (a stranger)", e, vec![]),
    ];
    for (label, who, want) in cases {
        let got: Vec<TradeSession> = fx.call_view::<TradeSession>(view_id, who);
        assert_eq!(
            got.len(),
            want.len(),
            "[ts2/view-participants] {label}: each of its sessions exactly once, nobody else's"
        );
        assert_eq!(
            encs(&got),
            encs(&want),
            "[ts2/view-participants] {label}: exactly its own sessions, full row values"
        );
    }
}

/// In the generated module definition `world_move` is PRIVATE and `my_world_move` is the one
/// view serving its row: public, caller-scoped and parameterless. Through the shipped view entry
/// point that view answers each caller its own row alone, and a caller with no row nothing.
///
/// kills: `public` on `world_move` (every client would read who moved away and when); a second
/// view over its rows; `my_world_move` taking a parameter or anonymous; a view body answering
/// nothing, every row, or another identity's row.
#[test]
fn world_move_is_private_and_my_world_move_is_its_one_read_path_lpw42_6() {
    use crate::account_checks::WorldMove;
    use spacetimedb::sats::bsatn;
    use spacetimedb::spacetimedb_lib::db::raw_def::v9::TableAccess;
    use spacetimedb::Identity;
    const TABLE: &str = "world_move";
    const VIEW: &str = "my_world_move";

    let fx = crate::native_host_tests::fixture();
    let def = fx.module_def();
    let tables = def.tables().unwrap_or_else(|| {
        panic!("[lpw42/describe-tables] the generated module def carries no Tables section")
    });
    let Some(table) = tables.iter().find(|t| &*t.source_name == TABLE) else {
        panic!("[lpw42/table-missing] `{TABLE}` is not a table of the generated module def")
    };
    assert_eq!(
        table.table_access,
        TableAccess::Private,
        "[lpw42/table-private] `{TABLE}` must be PRIVATE"
    );
    let ts = def.typespace().unwrap_or_else(|| {
        panic!("[lpw42/describe-typespace] the generated module def carries no typespace")
    });
    let views = def.views().unwrap_or_else(|| {
        panic!("[lpw42/describe-views] the generated module def carries no Views section")
    });
    let mut over_moves: Vec<String> = Vec::new();
    for v in views {
        let name = v.source_name.to_string();
        let (row_ref, columns) = ts2_view_row(ts, &v.return_type, &name);
        if row_ref == Some(table.product_type_ref) || columns.iter().any(|c| c == "moved_at_ms") {
            over_moves.push(name);
        }
    }
    assert_eq!(
        over_moves,
        [VIEW],
        "[lpw42/one-move-view] the only view over `{TABLE}` rows"
    );
    let Some(v) = views.iter().find(|v| &*v.source_name == VIEW) else {
        panic!("[lpw42/view-missing] `{VIEW}`")
    };
    assert!(v.is_public, "[lpw42/view-public] `{VIEW}` is public");
    assert!(
        !v.is_anonymous,
        "[lpw42/view-caller-scoped] `{VIEW}` must know its caller (ViewContext)"
    );
    assert!(
        v.params.elements.is_empty(),
        "[lpw42/view-no-params] `{VIEW}` takes parameters: a caller-chosen identity is a leak"
    );
    let view_id = usize::try_from(v.index).expect("a view index fits a usize");

    let moves = fx.table::<WorldMove>(TABLE, "identity", |r| r.identity);
    let id = |b: u8| Identity::from_byte_array([b; 32]);
    let (a, b, stranger) = (id(0xD1), id(0xD2), id(0xD3));
    let row_of = |identity: Identity, moved_at_ms: i64| WorldMove {
        identity,
        moved_at_ms,
    };
    moves.seed(&row_of(a, 1_700_000_000_111));
    moves.seed(&row_of(b, 1_700_000_000_222));
    let enc = |rows: &[WorldMove]| -> Vec<Vec<u8>> {
        rows.iter()
            .map(|r| bsatn::to_vec(r).expect("a row always BSATN-encodes"))
            .collect()
    };
    for (label, who, want) in [
        ("A", a, vec![row_of(a, 1_700_000_000_111)]),
        ("B", b, vec![row_of(b, 1_700_000_000_222)]),
        ("a stranger", stranger, vec![]),
    ] {
        let got: Vec<WorldMove> = fx.call_view::<WorldMove>(view_id, who);
        assert_eq!(
            enc(&got),
            enc(&want),
            "[lpw42/view-own-row] {label} reads exactly its own `{TABLE}` row through `{VIEW}`"
        );
    }
}

/// The generated module definition's access for `table`, and the views whose row is `table`'s
/// row type or a look-alike row carrying `marker` (a column only that row has). A control
/// table, `world_move`, read the same way finds `my_world_move`, so an empty answer is the
/// module's and never a scan that sees no view.
fn host_check_table_access_and_views(
    table: &str,
    marker: &str,
) -> (
    spacetimedb::spacetimedb_lib::db::raw_def::v9::TableAccess,
    Vec<String>,
) {
    use spacetimedb::spacetimedb_lib::db::raw_def::v9::TableAccess;
    let fx = crate::native_host_tests::fixture();
    let def = fx.module_def();
    let tables = def.tables().unwrap_or_else(|| {
        panic!("[host-check/describe-tables] the generated module def carries no Tables section")
    });
    let ts = def.typespace().unwrap_or_else(|| {
        panic!("[host-check/describe-typespace] the generated module def carries no typespace")
    });
    let views = def.views().unwrap_or_else(|| {
        panic!("[host-check/describe-views] the generated module def carries no Views section")
    });
    let views_over = |name: &str, marker: &str| -> (TableAccess, Vec<String>) {
        let Some(t) = tables.iter().find(|t| &*t.source_name == name) else {
            panic!("[host-check/table-missing] `{name}` is not a generated table")
        };
        let mut over: Vec<String> = Vec::new();
        for v in views {
            let view = v.source_name.to_string();
            let (row_ref, columns) = ts2_view_row(ts, &v.return_type, &view);
            if row_ref == Some(t.product_type_ref) || columns.iter().any(|c| c == marker) {
                over.push(view);
            }
        }
        (t.table_access, over)
    };
    let (_, control) = views_over("world_move", "moved_at_ms");
    assert_eq!(
        control,
        ["my_world_move"],
        "fixture: the view scan finds `my_world_move` over the `world_move` row"
    );
    views_over(table, marker)
}

/// In the generated module definition `world_egress` (the address the account service last saw
/// the world's requests leave from, per family) is PRIVATE, and no view returns its row, by its
/// own row type or by a look-alike row carrying `confirmed_at_ms`.
///
/// kills: `public` on `world_egress` (every client would read the world's own network address);
/// a view over its rows.
#[test]
fn world_egress_is_private_and_no_view_returns_its_row_lpw43_5() {
    use spacetimedb::spacetimedb_lib::db::raw_def::v9::TableAccess;
    let (access, views) = host_check_table_access_and_views("world_egress", "confirmed_at_ms");
    assert_eq!(
        access,
        TableAccess::Private,
        "[host-check/table-private] `world_egress` must be PRIVATE"
    );
    assert!(
        views.is_empty(),
        "[host-check/no-view] views returning `world_egress` rows: {views:?}"
    );
}

/// In the generated module definition `host_check_schedule` (the tick of the host account's own
/// check and when it last succeeded) is PRIVATE, and no view returns its row, by its own row
/// type or by a look-alike row carrying `last_success_ms`.
///
/// kills: `public` on `host_check_schedule` (every client would read when the host's account
/// was last confirmed); a view over its rows.
#[test]
fn host_check_schedule_is_private_and_no_view_returns_its_row_lpw43_2() {
    use spacetimedb::spacetimedb_lib::db::raw_def::v9::TableAccess;
    let (access, views) =
        host_check_table_access_and_views("host_check_schedule", "last_success_ms");
    assert_eq!(
        access,
        TableAccess::Private,
        "[host-check/table-private] `host_check_schedule` must be PRIVATE"
    );
    assert!(
        views.is_empty(),
        "[host-check/no-view] views returning `host_check_schedule` rows: {views:?}"
    );
}

// ---------------------------------------------------------------------------
// The admission roster (local-play design A1) and the ownership roster. Every client-callable
// reducer makes the admission check before anything else, except the owner-only reducers, which
// answer their own owner refusal, and `unbind_world_account`, which the rule does not gate, so a
// player the host refuses can still erase their own `world_account` row. Of the reducers that
// make the admission check, the gated ones make the ownership check right after it, in the one gate
// (`access::require_admitted`); the account's own five (its deletion and the cancel of it, its
// data export, and the two halves of a guest claim) make the admission check alone
// (`access::require_rule_admits`), so an account that is not entitled still reaches them. The
// owner-only reducers and `unbind_world_account` make no ownership check. The roster is the
// GENERATED client bindings (their file names); each probe runs the SHIPPED reducer fn over a
// client connection: the admission sweep as an unadmitted non-owner on a `Password` world, the
// ownership sweep (on the dev-enforcing build) as an admitted caller that is not entitled. Only
// the tables the gate reads are registered (and, for the ownership sweep, `player`, which seeds
// the joined caller), none of them writable, so a reducer that writes before it refuses aborts
// the test in the host. Dev-only reducers (`dev_reducers`,
// `load_test_zones`) are not in the generated bindings and get no probe.
// ---------------------------------------------------------------------------

mod admission_roster {
    use crate::access::{REJECT_NOT_ADMITTED, REJECT_NOT_WORLD_OWNER};
    use crate::native_host_tests::{fixture, Fixture, Handle};
    use crate::schema::{Config, PlayerSession, WorldAccess, WorldAccessRule, WorldAdmission};
    use spacetimedb::sats::bsatn;
    use spacetimedb::{Identity, ReducerContext, Serialize, Timestamp};
    use std::collections::BTreeSet;

    /// The generated TypeScript bindings: one `<reducer>_reducer.ts` per client-callable
    /// reducer, one `<procedure>_procedure.ts` per client-callable procedure and one
    /// `<name>_table.ts` per public table and view. Only the directory listing is read, never a
    /// file.
    const BINDINGS_DIR: &str =
        concat!(env!("CARGO_MANIFEST_DIR"), "/../client/src/module_bindings");
    const REDUCER_FILE_SUFFIX: &str = "_reducer.ts";
    const PROCEDURE_FILE_SUFFIX: &str = "_procedure.ts";
    const TABLE_FILE_SUFFIX: &str = "_table.ts";

    const T0: i64 = 1_700_000_000_000;

    /// The indexes the admission check reads through (canonical `{table}_{col}_idx_btree`
    /// names, the ones [`password_world`] registers): nothing else may be asked for before a
    /// player reducer refuses an unadmitted caller.
    const ADMISSION_CHECK_INDEXES: [&str; 3] = [
        "world_access_id_idx_btree",
        "config_id_idx_btree",
        "world_admission_identity_idx_btree",
    ];

    #[derive(Clone, Copy, Debug)]
    enum Kind {
        /// A player reducer: the admission check is its first statement.
        Player,
        /// An owner-only reducer: its owner refusal comes first.
        OwnerOnly,
        /// The one reducer the access rule does not gate: a player erases their own
        /// `world_account` row whatever the rule says of them.
        Ungated,
    }

    type Call = fn(&ReducerContext) -> Result<(), String>;

    fn probe(name: &'static str, kind: Kind, call: Call) -> (&'static str, Kind, Call) {
        (name, kind, call)
    }

    /// A well-typed identity argument that names nobody in the world.
    fn nobody() -> Identity {
        Identity::from_byte_array([0x5A; 32])
    }

    /// One row per client-callable reducer, calling the SHIPPED fn with well-typed dummies.
    fn probes() -> Vec<(&'static str, Kind, Call)> {
        use Kind::{OwnerOnly, Player, Ungated};
        vec![
            probe("accept_challenge", Player, |ctx| {
                crate::pvp::accept_challenge(ctx, 0, Vec::new())
            }),
            probe("ack_evolution_notices", Player, |ctx| {
                crate::evolution::ack_evolution_notices(ctx, 0)
            }),
            probe("advance_dialogue", Player, |ctx| {
                crate::npc::advance_dialogue(ctx, 0)
            }),
            probe("buy", Player, |ctx| crate::economy::buy(ctx, 0, 0, 0)),
            probe(
                "cancel_account_deletion",
                Player,
                crate::accounts::cancel_account_deletion,
            ),
            probe("cancel_challenge", Player, |ctx| {
                crate::pvp::cancel_challenge(ctx, 0)
            }),
            probe("cancel_queue", Player, |ctx| {
                crate::tactics::cancel_queue(ctx, 0, 0)
            }),
            probe("cancel_trade_session", Player, |ctx| {
                crate::trading_session::cancel_trade_session(ctx, 0)
            }),
            probe("care", Player, |ctx| crate::raising::care(ctx, 0)),
            probe("challenge_pvp", Player, |ctx| {
                crate::pvp::challenge_pvp(ctx, nobody(), Vec::new())
            }),
            probe("complete_guest_claim", Player, |ctx| {
                crate::accounts::complete_guest_claim(ctx, String::new())
            }),
            probe("confirm_trade_session", Player, |ctx| {
                crate::trading_session::confirm_trade_session(ctx, 0, 0)
            }),
            probe("consume_crystalized_essence", Player, |ctx| {
                crate::raising::consume_crystalized_essence(ctx, 0, 0)
            }),
            probe("decline_challenge", Player, |ctx| {
                crate::pvp::decline_challenge(ctx, 0)
            }),
            probe("delete_account", Player, crate::accounts::delete_account),
            probe("deploy_units", Player, |ctx| {
                crate::tactics::deploy_units(ctx, 0, Vec::new())
            }),
            probe("dismiss_dialogue", Player, crate::npc::dismiss_dialogue),
            probe("drop_world_binding", OwnerOnly, |ctx| {
                crate::world_binding::drop_world_binding(ctx, nobody())
            }),
            probe("enqueue_move", Player, |ctx| {
                crate::movement::enqueue_move(ctx, game_core::MoveInput::Jump, 0)
            }),
            probe("essence_train", Player, |ctx| {
                crate::raising::essence_train(ctx, 0, game_core::Affinity::Fire)
            }),
            probe("evolve", Player, |ctx| crate::evolution::evolve(ctx, 0, 0)),
            probe("forfeit", Player, |ctx| crate::tactics::forfeit(ctx, 0)),
            probe("heal_party", Player, |ctx| {
                crate::raising::heal_party(ctx, 0)
            }),
            probe("join_game", Player, |ctx| {
                crate::movement::join_game(ctx, String::new())
            }),
            probe("open_trade_session", Player, |ctx| {
                crate::trading_session::open_trade_session(ctx, nobody())
            }),
            probe("release_move", Player, crate::movement::release_move),
            probe(
                "request_data_export",
                Player,
                crate::privacy::request_data_export,
            ),
            probe("sell", Player, |ctx| crate::economy::sell(ctx, 0, 0)),
            probe("set_host_identity", OwnerOnly, |ctx| {
                crate::account_checks::set_host_identity(ctx, nobody())
            }),
            probe("set_nickname", Player, |ctx| {
                crate::monster_mgmt::set_nickname(ctx, 0, String::new())
            }),
            probe("set_party_slot", Player, |ctx| {
                crate::monster_mgmt::set_party_slot(ctx, 0, 0)
            }),
            probe("set_profile_name", Player, |ctx| {
                crate::ranking::set_profile_name(ctx, String::new())
            }),
            probe("set_trade_offer", Player, |ctx| {
                crate::trading_session::set_trade_offer(ctx, 0, Vec::new(), Vec::new(), 0)
            }),
            probe("set_world_access", OwnerOnly, |ctx| {
                crate::access::set_world_access(ctx, WorldAccessRule::Open, Vec::new())
            }),
            probe("set_world_allowlist", OwnerOnly, |ctx| {
                crate::world_binding::set_world_allowlist(ctx, Vec::new())
            }),
            probe("set_world_names", OwnerOnly, |ctx| {
                crate::world_binding::set_world_names(ctx, Vec::new())
            }),
            probe("start_guest_claim", Player, |ctx| {
                crate::accounts::start_guest_claim(ctx, String::new())
            }),
            probe("submit_queue", Player, |ctx| {
                crate::tactics::submit_queue(ctx, 0, 0, Vec::new())
            }),
            probe("sync_content", OwnerOnly, crate::sync_content),
            probe("talk", Player, |ctx| crate::npc::talk(ctx, 0)),
            probe("train", Player, |ctx| crate::raising::train(ctx, 0, 0)),
            probe(
                "unbind_world_account",
                Ungated,
                crate::world_binding::unbind_world_account,
            ),
        ]
    }

    /// The reducer names the generated bindings carry, from their file names.
    pub(super) fn generated_reducers() -> BTreeSet<String> {
        generated_files(REDUCER_FILE_SUFFIX)
    }

    /// The procedure names the generated bindings carry, from their file names.
    pub(super) fn generated_procedures() -> BTreeSet<String> {
        generated_files(PROCEDURE_FILE_SUFFIX)
    }

    /// The public table and view names the generated bindings carry, from their file names.
    pub(super) fn generated_client_tables() -> BTreeSet<String> {
        generated_files(TABLE_FILE_SUFFIX)
    }

    /// The names of the generated bindings files that end in `suffix`, without it.
    fn generated_files(suffix: &str) -> BTreeSet<String> {
        let entries = std::fs::read_dir(BINDINGS_DIR)
            .unwrap_or_else(|e| panic!("the generated bindings directory {BINDINGS_DIR}: {e}"));
        entries
            .map(|entry| {
                entry
                    .expect("a bindings directory entry reads")
                    .file_name()
                    .to_string_lossy()
                    .into_owned()
            })
            .filter_map(|file| file.strip_suffix(suffix).map(str::to_string))
            .collect()
    }

    fn at(ms: i64) -> Timestamp {
        Timestamp::from_micros_since_unix_epoch(ms * 1000)
    }

    fn enc<T: Serialize>(row: &T) -> Vec<u8> {
        bsatn::to_vec(row).expect("a row always BSATN-encodes")
    }

    fn owner() -> Identity {
        Identity::from_byte_array([0xA1; 32])
    }

    /// An identity that is not the owner and holds no admission row.
    fn caller() -> Identity {
        Identity::from_byte_array([0x3C; 32])
    }

    /// An identity the host admitted (it is not the caller).
    fn admitted() -> Identity {
        Identity::from_byte_array([0x3D; 32])
    }

    struct World<'a> {
        config: Handle<'a, Config, u32>,
        access: Handle<'a, WorldAccess, u32>,
        admission: Handle<'a, WorldAdmission>,
    }

    /// A world owned by [`owner`] whose one `world_access` row is `access`, with one admitted
    /// identity. Nothing is writable or scannable: a probe that writes or scans before it
    /// refuses aborts the test.
    fn world_with<'a>(fx: &'a Fixture, access: &WorldAccess) -> World<'a> {
        let w = World {
            config: fx.table_keyed::<Config, u32>("config", "id", |r| r.id),
            access: fx.table_keyed::<WorldAccess, u32>("world_access", "id", |r| r.id),
            admission: fx.table::<WorldAdmission>("world_admission", "identity", |r| r.identity),
        };
        w.config.seed(&Config {
            id: 0,
            content_version: 0,
            owner_identity: owner(),
        });
        w.access.seed(access);
        w.admission.seed(&WorldAdmission {
            identity: admitted(),
            admitted_at_ms: T0 - 1,
        });
        w
    }

    /// A `Password` world.
    fn password_world(fx: &Fixture) -> World<'_> {
        world_with(
            fx,
            &WorldAccess {
                id: 0,
                rule: WorldAccessRule::Password,
            },
        )
    }

    /// The `world_access` rows the owner's `set_world_access(Password, [])` leaves on a world
    /// that held no row, read back from a fixture of their own (which is dropped before the
    /// caller builds its world).
    fn rows_the_owner_sets() -> Vec<WorldAccess> {
        let fx = fixture();
        let config = fx.table_keyed::<Config, u32>("config", "id", |r| r.id);
        let access = fx
            .table_keyed::<WorldAccess, u32>("world_access", "id", |r| r.id)
            .unique()
            .writable();
        let _ = fx
            .table::<WorldAdmission>("world_admission", "identity", |r| r.identity)
            .unique()
            .writable();
        let _ = fx
            .table::<PlayerSession>("player_session", "identity", |r| r.identity)
            .scannable();
        config.seed(&Config {
            id: 0,
            content_version: 0,
            owner_identity: owner(),
        });
        assert_eq!(
            fx.run_as_conn_at(owner(), 0x0A11_0001, None, at(T0), |ctx| {
                crate::access::set_world_access(ctx, WorldAccessRule::Password, Vec::new())
            }),
            Ok(()),
            "the owner sets the world to Password"
        );
        access.rows()
    }

    /// Every stored row of the three registered tables, and their write counts.
    fn footprint(fx: &Fixture, w: &World<'_>) -> Vec<(&'static str, Vec<Vec<u8>>, u32)> {
        vec![
            (
                "config",
                w.config.rows().iter().map(enc).collect(),
                fx.writes_to("config"),
            ),
            (
                "world_access",
                w.access.rows().iter().map(enc).collect(),
                fx.writes_to("world_access"),
            ),
            (
                "world_admission",
                w.admission.rows().iter().map(enc).collect(),
                fx.writes_to("world_admission"),
            ),
        ]
    }

    /// Run `call` as the unadmitted non-owner over an anonymous client connection.
    fn run_probe(fx: &Fixture, call: Call) -> Result<(), String> {
        fx.run_as_conn_at(caller(), 0x0AD3_1700, None, at(T0), call)
    }

    /// The generated reducer roster and the probe table name the same set, in both
    /// directions: a client-callable reducer with no probe fails naming it, and so does a
    /// probe for a reducer the bindings do not have.
    ///
    /// kills: a client-callable reducer added with no admission probe; `set_world_access`
    /// missing from the published module (absent from the bindings).
    #[test]
    fn every_generated_reducer_has_exactly_one_admission_probe() {
        let generated = generated_reducers();
        let table = probes();
        let mut probed: BTreeSet<String> = BTreeSet::new();
        for (name, _, _) in &table {
            assert!(
                probed.insert((*name).to_string()),
                "the probe table names `{name}` twice"
            );
        }
        let unprobed: Vec<&String> = generated.difference(&probed).collect();
        assert!(
            unprobed.is_empty(),
            "client-callable reducers in the generated bindings with no admission probe: \
             {unprobed:?}"
        );
        let stale: Vec<&String> = probed.difference(&generated).collect();
        assert!(
            stale.is_empty(),
            "admission probes for reducers the generated bindings do not have: {stale:?}"
        );
        assert_eq!(
            generated.len(),
            42,
            "the generated roster: forty-two client-callable reducers"
        );
    }

    /// Every player reducer, called by the unadmitted non-owner on `w` (`world` names it in a
    /// failure), answers exactly the admission refusal and leaves the world as it found it (a
    /// write or a scan before the check aborts in the host). After each probe the host's
    /// index-request log holds nothing but the entry point's own names and the admission
    /// check's three, so an index read before the check fails naming the reducer (a read over
    /// an unregistered index hands out no row, so only this log can see it).
    fn assert_every_player_reducer_refuses_first(fx: &Fixture, w: &World<'_>, world: &str) {
        let before = footprint(fx, w);
        // The index names the entry point itself asks for, then the admission check's own:
        // the rule row, the config row and the admission row, each on its key.
        assert_eq!(run_probe(fx, |_| Ok(())), Ok(()), "the entry point runs");
        let mut allowed: BTreeSet<String> = fx.requested_indexes().into_iter().collect();
        for index in ADMISSION_CHECK_INDEXES {
            allowed.insert(index.to_string());
        }
        let mut checked = 0usize;
        // Asserted per probe, in roster order: a reducer that runs on past a missing check
        // may write and abort the host, so the first wrong answer is reported before that.
        for (name, kind, call) in probes() {
            if !matches!(kind, Kind::Player) {
                continue;
            }
            checked += 1;
            let got = run_probe(fx, call);
            let foreign: Vec<String> = fx
                .requested_indexes()
                .into_iter()
                .filter(|index| !allowed.contains(index))
                .collect();
            assert!(
                foreign.is_empty(),
                "`{name}` asked this host for {foreign:?} before refusing (result {got:?}) on \
                 {world}: the admission check must come before every read"
            );
            assert_eq!(
                got,
                Err(REJECT_NOT_ADMITTED.to_string()),
                "`{name}` called by an unadmitted caller on {world} must answer the admission \
                 refusal first"
            );
        }
        assert_eq!(
            checked, 35,
            "thirty-five player reducers are probed (`join_game` and \
             `delete_account` among them)"
        );
        assert_eq!(
            footprint(fx, w),
            before,
            "the refusals on {world} write nothing to config, world_access or world_admission"
        );
    }

    /// The sweep on a `Password` world.
    ///
    /// kills: a client-callable reducer with no admission check; one whose check is not its
    /// first statement (it reads, writes or scans first, or refuses with its own earlier
    /// error).
    #[test]
    fn every_player_reducer_refuses_an_unadmitted_caller_before_anything_else() {
        let fx = fixture();
        let w = password_world(&fx);
        assert_every_player_reducer_refuses_first(&fx, &w, "a Password world");
    }

    /// The sweep on a world whose `Password` row the owner's `set_world_access(Password, [])`
    /// wrote: a caller the owner never admitted is refused by every player reducer.
    ///
    /// kills: `Password` refused for want of a password (no such world can exist); a player
    /// reducer that lets a never-admitted caller through on a world the owner set.
    #[test]
    fn every_player_reducer_refuses_a_never_admitted_caller_on_a_world_the_owner_set_lpw20_3() {
        let rows = rows_the_owner_sets();
        assert_eq!(rows.len(), 1, "the owner's call leaves one rule row");
        assert_eq!(rows[0].rule, WorldAccessRule::Password);
        let fx = fixture();
        let w = world_with(&fx, &rows[0]);
        assert_every_player_reducer_refuses_first(
            &fx,
            &w,
            "a Password world the owner set through set_world_access",
        );
    }

    /// The owner-only set is exactly `sync_content`, `set_world_access`, `set_host_identity` and
    /// the three owner-only world-binding reducers (`drop_world_binding`, `set_world_names`,
    /// `set_world_allowlist`); each,
    /// called by an unadmitted non-owner on a `Password` world, answers its OWN owner refusal
    /// (never the admission check's), with no write. `sync_content`'s refusal is read from the
    /// same caller on the same world with no access row, where no admission check can apply.
    ///
    /// kills: an owner-only reducer that consults admission before ownership; the access
    /// reducers refusing a non-owner with anything but the world-owner refusal; a reducer
    /// quietly moved out of the admission check by being declared owner-only.
    #[test]
    fn only_the_owner_reducers_answer_their_owner_refusal_before_any_admission_check() {
        let owner_only: BTreeSet<&str> = probes()
            .into_iter()
            .filter(|(_, kind, _)| matches!(kind, Kind::OwnerOnly))
            .map(|(name, _, _)| name)
            .collect();
        assert_eq!(
            owner_only,
            BTreeSet::from([
                "drop_world_binding",
                "set_host_identity",
                "set_world_access",
                "set_world_allowlist",
                "set_world_names",
                "sync_content",
            ]),
            "the owner-only set is pinned exactly"
        );

        let fx = fixture();
        let w = password_world(&fx);
        let sync_refusal = {
            let rows = w.access.rows();
            assert_eq!(w.access.remove(0), 1, "fixture: the access row is removed");
            let got = run_probe(&fx, crate::sync_content);
            for r in &rows {
                w.access.seed(r);
            }
            got.expect_err("sync_content refuses a non-owner on an open world")
        };
        assert_ne!(sync_refusal, REJECT_NOT_ADMITTED);
        fx.reset_writes();
        let before = footprint(&fx, &w);

        for (name, kind, call) in probes() {
            if !matches!(kind, Kind::OwnerOnly) {
                continue;
            }
            let want = if name == "sync_content" {
                sync_refusal.clone()
            } else {
                REJECT_NOT_WORLD_OWNER.to_string()
            };
            assert_eq!(
                run_probe(&fx, call),
                Err(want),
                "`{name}` called by an unadmitted non-owner must answer its owner refusal"
            );
        }
        assert_eq!(
            footprint(&fx, &w),
            before,
            "the owner refusals write nothing"
        );
    }

    /// The ungated set is exactly `unbind_world_account`. Called by an unadmitted non-owner on
    /// a `Password` world, it does not answer the admission refusal: it answers `Ok` and
    /// writes nothing, since that caller holds no `world_account` row to erase. (`world_account`
    /// is not registered here, so a write to it would abort the host.)
    ///
    /// kills: an admission check in `unbind_world_account` (a player the host removed could
    /// not erase their own row); a write for a caller with no row; another reducer
    /// declared ungated. A control against the inert reducer.
    #[test]
    fn only_unbind_world_account_skips_the_admission_check_and_answers_ok_with_no_write_lpw22_3() {
        let ungated: BTreeSet<&str> = probes()
            .into_iter()
            .filter(|(_, kind, _)| matches!(kind, Kind::Ungated))
            .map(|(name, _, _)| name)
            .collect();
        assert_eq!(
            ungated,
            BTreeSet::from(["unbind_world_account"]),
            "the ungated set is pinned exactly"
        );

        let fx = fixture();
        let w = password_world(&fx);
        fx.reset_writes();
        let before = footprint(&fx, &w);
        for (name, kind, call) in probes() {
            if !matches!(kind, Kind::Ungated) {
                continue;
            }
            assert_eq!(
                run_probe(&fx, call),
                Ok(()),
                "`{name}` called by an unadmitted caller with no account row answers Ok"
            );
        }
        assert_eq!(
            footprint(&fx, &w),
            before,
            "the ungated reducer writes nothing for a caller with no account row"
        );
    }

    // --- The ownership roster ------------------------------------------------------------

    /// Which check a client-callable reducer makes about what its caller owns.
    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    enum Ownership {
        /// The gate: the admission check, then the ownership check.
        Gated,
        /// The admission check alone: a reducer an account reaches whatever it owns.
        AccountsOwn,
        /// Its owner check alone.
        OwnerOnly,
        /// No check.
        Ungated,
    }

    /// The account's own reducers: its deletion and the cancel of it, its data export, and the
    /// two halves of a guest claim.
    const ACCOUNTS_OWN: [&str; 5] = [
        "cancel_account_deletion",
        "complete_guest_claim",
        "delete_account",
        "request_data_export",
        "start_guest_claim",
    ];

    const OWNER_ONLY: [&str; 6] = [
        "drop_world_binding",
        "set_host_identity",
        "set_world_access",
        "set_world_allowlist",
        "set_world_names",
        "sync_content",
    ];

    const UNGATED: [&str; 1] = ["unbind_world_account"];

    /// The gated set, pinned by name.
    const GATED: [&str; 30] = [
        "accept_challenge",
        "ack_evolution_notices",
        "advance_dialogue",
        "buy",
        "cancel_challenge",
        "cancel_queue",
        "cancel_trade_session",
        "care",
        "challenge_pvp",
        "confirm_trade_session",
        "consume_crystalized_essence",
        "decline_challenge",
        "deploy_units",
        "dismiss_dialogue",
        "enqueue_move",
        "essence_train",
        "evolve",
        "forfeit",
        "heal_party",
        "join_game",
        "open_trade_session",
        "release_move",
        "sell",
        "set_nickname",
        "set_party_slot",
        "set_profile_name",
        "set_trade_offer",
        "submit_queue",
        "talk",
        "train",
    ];

    /// A reducer no exempt pin names is gated.
    fn ownership_of(name: &str) -> Ownership {
        if ACCOUNTS_OWN.contains(&name) {
            Ownership::AccountsOwn
        } else if OWNER_ONLY.contains(&name) {
            Ownership::OwnerOnly
        } else if UNGATED.contains(&name) {
            Ownership::Ungated
        } else {
            Ownership::Gated
        }
    }

    fn names(xs: &[&str]) -> BTreeSet<String> {
        xs.iter().map(|x| (*x).to_string()).collect()
    }

    /// Every reducer of the generated bindings is in exactly one of the four ownership kinds:
    /// the account's own five, the owner-only six and `unbind_world_account` by name, and the
    /// gated set the rest, thirty, each pinned by name. Each reducer's ownership kind agrees
    /// with its admission probe's kind.
    ///
    /// kills: a reducer added to the bindings outside the gated set with no pin naming it; an
    /// exempt pin naming a reducer the bindings lack; a gated or account reducer that makes no
    /// admission check; an owner-only or ungated reducer counted as gated.
    #[test]
    fn every_generated_reducer_is_in_one_ownership_kind_and_every_unpinned_one_is_gated_lpw36_1() {
        let generated = generated_reducers();
        let kinds: Vec<(&'static str, Kind)> = probes()
            .into_iter()
            .map(|(name, kind, _)| (name, kind))
            .collect();
        for name in &generated {
            let kind = kinds
                .iter()
                .find(|(probed, _)| *probed == name.as_str())
                .map(|(_, kind)| *kind)
                .unwrap_or_else(|| panic!("`{name}` has no admission probe"));
            let own = ownership_of(name);
            let agrees = match own {
                Ownership::Gated | Ownership::AccountsOwn => matches!(kind, Kind::Player),
                Ownership::OwnerOnly => matches!(kind, Kind::OwnerOnly),
                Ownership::Ungated => matches!(kind, Kind::Ungated),
            };
            assert!(
                agrees,
                "`{name}` is {own:?} for ownership and {kind:?} for admission"
            );
        }
        let of = |want: Ownership| -> BTreeSet<String> {
            generated
                .iter()
                .filter(|name| ownership_of(name) == want)
                .cloned()
                .collect()
        };
        assert_eq!(
            of(Ownership::AccountsOwn),
            names(&ACCOUNTS_OWN),
            "the account's own five"
        );
        assert_eq!(
            of(Ownership::OwnerOnly),
            names(&OWNER_ONLY),
            "the owner-only six"
        );
        assert_eq!(
            of(Ownership::Ungated),
            names(&UNGATED),
            "the one ungated reducer"
        );
        let gated = of(Ownership::Gated);
        assert_eq!(
            gated,
            names(&GATED),
            "the gated set is every generated reducer no exempt pin names"
        );
        assert_eq!(gated.len(), 30, "thirty gated reducers");
        assert_eq!(
            ACCOUNTS_OWN.len() + OWNER_ONLY.len() + UNGATED.len() + gated.len(),
            generated.len(),
            "each generated reducer is in exactly one kind"
        );
    }

    /// The shipped reducers on the dev-enforcing build: every gated reducer refuses an admitted
    /// caller that is not entitled with the ownership error, after the admission check and before
    /// anything else.
    #[cfg(all(feature = "dev_issuers", not(feature = "open_join")))]
    mod acs6_enforcing_gate {
        use super::*;
        use crate::account_checks::WorldAccount;
        use crate::accounts::{
            entitled, ALLOWED_AUDIENCE, BUILD_PROFILE, DEV_LOGIN_ISSUERS, ENTITLEMENT_BASE_GAME,
            ERR_OWNERSHIP_REQUIRED,
        };
        use crate::schema::Player;
        use std::panic::{catch_unwind, AssertUnwindSafe};

        /// The index the ownership check reads a caller's `world_account` row through.
        const OWNERSHIP_INDEX: &str = "world_account_identity_idx_btree";
        const CONN: u128 = 0x0AD3_3601;
        const HANDLE: &str = "k1.gate-3d3d3d3d";
        const OWNER_HANDLE: &str = "k1.owner-a1a1a1a1";

        fn rule_row(rule: WorldAccessRule) -> WorldAccess {
            WorldAccess { id: 0, rule }
        }

        /// A token from the first dev login issuer for this application; it names the base game
        /// when `claim`.
        fn dev_token(claim: bool) -> String {
            let ent = if claim {
                format!(r#","mr_ent":["{ENTITLEMENT_BASE_GAME}"]"#)
            } else {
                String::new()
            };
            format!(
                r#"{{"iss":"{}","sub":"s","aud":"{}"{ent},"iat":1,"exp":2}}"#,
                DEV_LOGIN_ISSUERS[0], ALLOWED_AUDIENCE[0]
            )
        }

        /// The token the host mints for a connection that brought none.
        fn host_minted() -> String {
            r#"{"iss":"localhost","sub":"host-sub","aud":["spacetimedb"],"iat":1}"#.to_string()
        }

        fn account_row(who: Identity, handle: &str, is_entitled: bool) -> WorldAccount {
            WorldAccount {
                handle: handle.to_string(),
                identity: who,
                entitled: is_entitled,
                checked_at_ms: T0 - 1_000,
                is_host: false,
            }
        }

        /// The tables beside [`World`]'s, each by `identity`: `world_account`, which the
        /// ownership check reads, and `player`, which seeds the caller that has joined and lets a
        /// gated reducer that reads it past the gate be seen. Neither is writable or scannable.
        struct Owned<'a> {
            accounts: Handle<'a, WorldAccount>,
            players: Handle<'a, Player>,
        }

        fn owned(fx: &Fixture) -> Owned<'_> {
            Owned {
                accounts: fx.table::<WorldAccount>("world_account", "identity", |r| r.identity),
                players: fx.table::<Player>("player", "identity", |r| r.identity),
            }
        }

        /// Every stored row of the five registered tables, and their write counts.
        fn everything(
            fx: &Fixture,
            w: &World<'_>,
            o: &Owned<'_>,
        ) -> Vec<(&'static str, Vec<Vec<u8>>, u32)> {
            let mut out = footprint(fx, w);
            out.push((
                "world_account",
                o.accounts.rows().iter().map(enc).collect(),
                fx.writes_to("world_account"),
            ));
            out.push((
                "player",
                o.players.rows().iter().map(enc).collect(),
                fx.writes_to("player"),
            ));
            out
        }

        fn run_as(
            fx: &Fixture,
            who: Identity,
            jwt: Option<&str>,
            call: Call,
        ) -> Result<(), String> {
            fx.run_as_conn_at(who, CONN, jwt, at(T0), call)
        }

        /// Every gated reducer, called by `who` over `jwt`, answers exactly the ownership error,
        /// in roster order, naming the reducer that does not; no registered table changes or
        /// takes a write; and the host's index-request log holds nothing beyond the entry point's
        /// own names, the admission check's and [`OWNERSHIP_INDEX`].
        fn assert_every_gated_reducer_refuses(
            fx: &Fixture,
            w: &World<'_>,
            o: &Owned<'_>,
            who: Identity,
            jwt: Option<&str>,
            case: &str,
        ) {
            assert_eq!(
                run_as(fx, who, jwt, |_| Ok(())),
                Ok(()),
                "{case}: the entry point runs"
            );
            let mut allowed: BTreeSet<String> = fx.requested_indexes().into_iter().collect();
            for index in ADMISSION_CHECK_INDEXES {
                allowed.insert(index.to_string());
            }
            allowed.insert(OWNERSHIP_INDEX.to_string());
            assert!(
                !fx.run_as_conn_at(who, CONN, jwt, at(T0), |ctx| entitled(ctx, &BUILD_PROFILE)),
                "{case}: fixture: the caller is not entitled on this build"
            );
            assert_eq!(
                fx.run_as_conn_at(who, CONN, jwt, at(T0), |ctx| {
                    crate::access::require_rule_admits(ctx, "fixture")
                }),
                Ok(()),
                "{case}: fixture: the access rule admits the caller"
            );
            fx.reset_writes();
            let before = everything(fx, w, o);
            let mut checked = 0usize;
            for (name, _, call) in probes() {
                if ownership_of(name) != Ownership::Gated {
                    continue;
                }
                checked += 1;
                let got = catch_unwind(AssertUnwindSafe(|| run_as(fx, who, jwt, call)))
                    .unwrap_or_else(|_| Err(format!("`{name}` aborted the host")));
                assert_eq!(
                    got,
                    Err(ERR_OWNERSHIP_REQUIRED.to_string()),
                    "`{name}` called by {case} must answer the ownership refusal"
                );
                let foreign: Vec<String> = fx
                    .requested_indexes()
                    .into_iter()
                    .filter(|index| !allowed.contains(index))
                    .collect();
                assert!(
                    foreign.is_empty(),
                    "`{name}` asked this host for {foreign:?} before refusing {case}"
                );
                assert_eq!(
                    everything(fx, w, o),
                    before,
                    "`{name}` refusing {case} writes nothing"
                );
            }
            assert_eq!(checked, 30, "{case}: thirty gated reducers are probed");
        }

        /// kills: a gated reducer that makes no ownership check (it runs on, answers its own
        /// error or aborts the host); the ownership check kept in `join_game` alone.
        #[test]
        fn every_gated_reducer_refuses_an_admitted_caller_with_no_token_and_no_row_on_an_open_world_lpw36_1(
        ) {
            let fx = fixture();
            let w = world_with(&fx, &rule_row(WorldAccessRule::Open));
            let o = owned(&fx);
            assert_every_gated_reducer_refuses(
                &fx,
                &w,
                &o,
                caller(),
                None,
                "a caller with no token and no row on an Open world",
            );
        }

        /// kills: a gated reducer that makes no ownership check; an admission row read as an
        /// entitlement.
        #[test]
        fn every_gated_reducer_refuses_an_admitted_caller_with_no_token_and_no_row_on_a_password_world_lpw36_1(
        ) {
            let fx = fixture();
            let w = password_world(&fx);
            let o = owned(&fx);
            assert_every_gated_reducer_refuses(
                &fx,
                &w,
                &o,
                admitted(),
                None,
                "an admitted caller with no token and no row on a Password world",
            );
        }

        /// kills: the host-minted token read as an entitlement.
        #[test]
        fn every_gated_reducer_refuses_an_admitted_caller_with_the_host_minted_token_lpw36_1() {
            let fx = fixture();
            let w = password_world(&fx);
            let o = owned(&fx);
            let host = host_minted();
            assert_every_gated_reducer_refuses(
                &fx,
                &w,
                &o,
                admitted(),
                Some(host.as_str()),
                "an admitted caller with the host-minted token",
            );
        }

        /// A caller that has joined (it holds a `player` row) whose `world_account` row says
        /// `entitled: false` and whose token, from a trusted issuer, lacks the claim; the owner's
        /// row beside it says entitled.
        ///
        /// kills: a `player` row read as an entitlement; a trusted issuer read as one; the row of
        /// another identity read for the caller; a gate that asks only callers with no row.
        #[test]
        fn every_gated_reducer_refuses_a_joined_caller_whose_row_says_not_entitled_lpw36_1() {
            let fx = fixture();
            let w = password_world(&fx);
            let o = owned(&fx);
            o.players.seed(&Player {
                identity: admitted(),
                entity_id: 1,
                name: "Ada".to_string(),
                online: true,
                discriminator: 1,
                lead_level: 0,
            });
            o.accounts.seed(&account_row(admitted(), HANDLE, false));
            o.accounts.seed(&account_row(owner(), OWNER_HANDLE, true));
            let claimless = dev_token(false);
            assert_every_gated_reducer_refuses(
                &fx,
                &w,
                &o,
                admitted(),
                Some(claimless.as_str()),
                "a joined caller whose row says not entitled and whose token lacks the claim",
            );
        }

        /// The world's owner, not entitled, on a `Password` world: the rule admits it with no
        /// admission row, and the ownership check asks it like anyone.
        ///
        /// kills: the owner exempted from the ownership check.
        #[test]
        fn every_gated_reducer_refuses_the_world_owner_who_is_not_entitled_lpw36_1() {
            let fx = fixture();
            let w = password_world(&fx);
            let o = owned(&fx);
            assert!(
                w.admission.rows().iter().all(|r| r.identity != owner()),
                "fixture: the owner holds no admission row"
            );
            assert_every_gated_reducer_refuses(
                &fx,
                &w,
                &o,
                owner(),
                None,
                "the world's owner, not entitled, on a Password world",
            );
        }

        /// The admission sweep on the dev-enforcing build: every reducer that makes the admission
        /// check answers its refusal to an unadmitted caller first, with no index asked for beyond
        /// the admission check's, so no ownership read comes before it.
        ///
        /// kills: the ownership check placed before the admission check.
        #[test]
        fn every_player_reducer_answers_the_admission_refusal_before_any_ownership_read_lpw36_1() {
            let fx = fixture();
            let w = password_world(&fx);
            assert_every_player_reducer_refuses_first(
                &fx,
                &w,
                "a Password world on the dev-enforcing build",
            );
            assert!(
                !fx.run_as_conn_at(caller(), 0x0AD3_1700, None, at(T0), |ctx| {
                    entitled(ctx, &BUILD_PROFILE)
                }),
                "fixture: the unadmitted caller is not entitled either"
            );
        }

        /// The shipped gate passes a caller entitled by its `world_account` row alone (no
        /// token), and refuses the same caller with nothing written once the row says
        /// `entitled: false`.
        ///
        /// kills: a gate that never asks about ownership; one blind to the stored row.
        #[test]
        fn the_shipped_gate_passes_a_caller_entitled_by_its_row_alone_and_refuses_it_when_the_row_says_not_lpw36_1(
        ) {
            let fx = fixture();
            let w = password_world(&fx);
            let o = owned(&fx);
            let gate = |who: Identity| {
                fx.run_as_conn_at(who, CONN, None, at(T0), |ctx| {
                    crate::access::require_admitted(ctx, "care")
                })
            };
            o.accounts.seed(&account_row(admitted(), HANDLE, true));
            fx.reset_writes();
            let before = everything(&fx, &w, &o);
            assert_eq!(
                gate(admitted()),
                Ok(()),
                "a row that says entitled, no token"
            );
            assert_eq!(everything(&fx, &w, &o), before, "passing writes nothing");
            assert_eq!(o.accounts.remove(admitted()), 1, "fixture: the row goes");
            o.accounts.seed(&account_row(admitted(), HANDLE, false));
            let before = everything(&fx, &w, &o);
            assert_eq!(
                gate(admitted()),
                Err(ERR_OWNERSHIP_REQUIRED.to_string()),
                "the same row saying not entitled"
            );
            assert_eq!(
                everything(&fx, &w, &o),
                before,
                "the refusal writes nothing"
            );
        }

        /// The shipped gate passes a caller entitled by its token alone (no row), and refuses the
        /// same caller with nothing written over a token from the same issuer without the claim.
        ///
        /// kills: a gate that never asks about ownership; one blind to the token; the claim not
        /// read.
        #[test]
        fn the_shipped_gate_passes_a_caller_entitled_by_its_token_alone_and_refuses_a_token_without_the_claim_lpw36_1(
        ) {
            let fx = fixture();
            let w = password_world(&fx);
            let o = owned(&fx);
            o.accounts.seed(&account_row(owner(), OWNER_HANDLE, true));
            let gate = |jwt: &str| {
                fx.run_as_conn_at(admitted(), CONN, Some(jwt), at(T0), |ctx| {
                    crate::access::require_admitted(ctx, "care")
                })
            };
            let entitling = dev_token(true);
            let claimless = dev_token(false);
            fx.reset_writes();
            let before = everything(&fx, &w, &o);
            assert_eq!(
                gate(entitling.as_str()),
                Ok(()),
                "an entitling token, no row"
            );
            assert_eq!(
                gate(claimless.as_str()),
                Err(ERR_OWNERSHIP_REQUIRED.to_string()),
                "the same issuer's token without the claim"
            );
            assert_eq!(everything(&fx, &w, &o), before, "neither call writes");
        }

        /// Every `log` record of this test PROCESS. NEXTEST-ONLY: one logger may be installed
        /// per process, so plain `cargo test` (one process for every test) fails all but the
        /// first installer.
        struct RosterLogSink(std::sync::Mutex<Vec<String>>);

        impl log::Log for RosterLogSink {
            fn enabled(&self, _: &log::Metadata<'_>) -> bool {
                true
            }
            fn log(&self, record: &log::Record<'_>) {
                self.0
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .push(record.args().to_string());
            }
            fn flush(&self) {}
        }

        static ROSTER_LOGS: RosterLogSink = RosterLogSink(std::sync::Mutex::new(Vec::new()));

        /// The captured lines whose `evt` is `reject`.
        fn roster_reject_lines() -> Vec<String> {
            ROSTER_LOGS
                .0
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .iter()
                .filter(|line| line.contains(r#""evt":"reject""#))
                .cloned()
                .collect()
        }

        fn clear_roster_logs() {
            ROSTER_LOGS
                .0
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clear();
        }

        /// The reject line for `reducer`, `who` and `reason`.
        fn roster_reject_line(reducer: &str, who: Identity, reason: &str) -> String {
            format!(
                r#"{{"evt":"reject","reducer":"{reducer}","sender":"{who}","reason":"{reason}"}}"#
            )
        }

        /// Every gated reducer, called by `who` over `jwt`, answers the ownership error and logs
        /// exactly one reject line: under its own roster name, for `who`, with the ownership
        /// reason.
        fn assert_every_gated_reducer_logs_its_refusal_once(
            fx: &Fixture,
            who: Identity,
            jwt: Option<&str>,
            case: &str,
        ) {
            assert!(
                !fx.run_as_conn_at(who, CONN, jwt, at(T0), |ctx| entitled(ctx, &BUILD_PROFILE)),
                "{case}: fixture: the caller is not entitled on this build"
            );
            assert_eq!(
                fx.run_as_conn_at(who, CONN, jwt, at(T0), |ctx| {
                    crate::access::require_rule_admits(ctx, "fixture")
                }),
                Ok(()),
                "{case}: fixture: the access rule admits the caller"
            );
            let mut checked = 0usize;
            for (name, _, call) in probes() {
                if ownership_of(name) != Ownership::Gated {
                    continue;
                }
                checked += 1;
                clear_roster_logs();
                let got = catch_unwind(AssertUnwindSafe(|| run_as(fx, who, jwt, call)))
                    .unwrap_or_else(|_| Err(format!("`{name}` aborted the host")));
                assert_eq!(
                    got,
                    Err(ERR_OWNERSHIP_REQUIRED.to_string()),
                    "`{name}` called by {case} must answer the ownership refusal"
                );
                assert_eq!(
                    roster_reject_lines(),
                    vec![roster_reject_line(name, who, ERR_OWNERSHIP_REQUIRED)],
                    "`{name}` called by {case}: exactly one reject line, under `{name}`"
                );
            }
            assert_eq!(checked, 30, "{case}: thirty gated reducers are checked");
        }

        /// Each shipped gated reducer logs its ownership refusal exactly once, under its own
        /// name, for an admitted caller with no token and no row on an `Open` world and for a
        /// joined caller whose row says not entitled over a trusted issuer's claimless token.
        ///
        /// kills: a gated reducer that hands the gate another reducer's name; a gated reducer
        /// whose ownership refusal is not logged or is logged twice.
        #[test]
        fn every_gated_reducer_logs_its_ownership_refusal_once_under_its_own_name() {
            log::set_logger(&ROSTER_LOGS)
                .expect("no logger installed in this test process (nextest)");
            log::set_max_level(log::LevelFilter::Info);

            // i. an admitted caller with no token and no row on an Open world.
            {
                let fx = fixture();
                let _w = world_with(&fx, &rule_row(WorldAccessRule::Open));
                let _o = owned(&fx);
                assert_every_gated_reducer_logs_its_refusal_once(
                    &fx,
                    caller(),
                    None,
                    "a caller with no token and no row on an Open world",
                );
            }

            // ii. a joined caller whose row says not entitled, over a claimless trusted token.
            {
                let fx = fixture();
                let _w = password_world(&fx);
                let o = owned(&fx);
                o.players.seed(&Player {
                    identity: admitted(),
                    entity_id: 1,
                    name: "Ada".to_string(),
                    online: true,
                    discriminator: 1,
                    lead_level: 0,
                });
                o.accounts.seed(&account_row(admitted(), HANDLE, false));
                o.accounts.seed(&account_row(owner(), OWNER_HANDLE, true));
                let claimless = dev_token(false);
                assert_every_gated_reducer_logs_its_refusal_once(
                    &fx,
                    admitted(),
                    Some(claimless.as_str()),
                    "a joined caller whose row says not entitled and whose token lacks the claim",
                );
            }
        }
    }
}

// ---------------------------------------------------------------------------
// No reducer takes a password, a hash of one or a value derived from one. The census visits
// every reducer the build declares, client-callable and private (lifecycle and scheduled)
// alike, the dev builds' too. The native host's own module definition registers no module
// reducer (its one reducer is the `run_as` trampoline), so the census builds the definition
// itself: each SHIPPED reducer is described exactly as its `#[spacetimedb::reducer]` describer
// describes it (`spacetimedb::rt::register_reducer`: the argument schema from the fn's own
// signature, the argument names the macro recorded). The list it describes is checked whole
// against the generated artifacts: the client-callable reducers are exactly the generated
// bindings' reducers, the scheduled ones exactly the functions the module definition's
// scheduled tables name, and the lifecycle ones one per lifecycle event.
// ---------------------------------------------------------------------------

mod reducer_arguments {
    use crate::native_host_tests::fixture;
    use spacetimedb::rt::{Args, FnInfo, Reducer, ReducerFn};
    use spacetimedb::sats::{AlgebraicType, AlgebraicTypeRef, ProductType, Typespace};
    use spacetimedb::spacetimedb_lib::db::raw_def::v10::{RawModuleDefV10, RawModuleDefV10Builder};
    use std::collections::BTreeSet;

    /// The part of the module a described reducer belongs to; each is checked whole its own
    /// way in [`the_module`].
    const CLIENT: &str = "client-callable";
    const SCHEDULED: &str = "scheduled";
    const LIFECYCLE: &str = "lifecycle";
    const DEV: &str = "dev-build";

    /// The definition being built, and the part each described reducer belongs to.
    #[derive(Default)]
    struct Declared {
        module: RawModuleDefV10Builder,
        parts: Vec<(&'static str, &'static str)>,
    }

    /// Describe the SHIPPED reducer `I` into `declared` as `spacetimedb::rt::register_reducer`
    /// describes it: the schema of its arguments from the fn's signature `A` and the names in
    /// `I::ARG_NAMES`, as a lifecycle reducer when the macro made it one.
    fn declare<'a, A: Args<'a>, I: FnInfo<Invoke = ReducerFn>>(
        declared: &mut Declared,
        part: &'static str,
        _reducer: impl Reducer<'a, A>,
    ) {
        let params = A::schema::<I>(&mut declared.module);
        match I::LIFECYCLE {
            Some(lifecycle) => declared
                .module
                .add_lifecycle_reducer(lifecycle, I::NAME, params),
            None => declared.module.add_reducer(I::NAME, params),
        }
        declared.parts.push((part, I::NAME));
    }

    /// [`declare`] the reducer at `$path`, named as the `FnInfo` type the reducer macro
    /// generates and as the fn itself.
    macro_rules! declare_reducer {
        ($declared:expr, $part:expr, $path:path) => {
            declare::<_, $path>($declared, $part, $path)
        };
    }

    /// The names described for `part`.
    fn names_of(declared: &Declared, part: &str) -> BTreeSet<String> {
        declared
            .parts
            .iter()
            .filter(|(p, _)| *p == part)
            .map(|(_, name)| (*name).to_string())
            .collect()
    }

    /// The definition of every reducer this build declares, checked whole: the client-callable
    /// ones are exactly the generated bindings' reducers, the scheduled ones exactly the
    /// functions the native host's module definition (every table registered) names in its
    /// schedules, the lifecycle ones one per lifecycle event, and no dev-build reducer is in
    /// the bindings; no reducer is described twice.
    fn the_module() -> RawModuleDefV10 {
        let mut declared = Declared::default();
        let d = &mut declared;
        declare_reducer!(d, CLIENT, crate::pvp::accept_challenge);
        declare_reducer!(d, CLIENT, crate::evolution::ack_evolution_notices);
        declare_reducer!(d, CLIENT, crate::npc::advance_dialogue);
        declare_reducer!(d, CLIENT, crate::economy::buy);
        declare_reducer!(d, CLIENT, crate::accounts::cancel_account_deletion);
        declare_reducer!(d, CLIENT, crate::pvp::cancel_challenge);
        declare_reducer!(d, CLIENT, crate::tactics::cancel_queue);
        declare_reducer!(d, CLIENT, crate::trading_session::cancel_trade_session);
        declare_reducer!(d, CLIENT, crate::raising::care);
        declare_reducer!(d, CLIENT, crate::pvp::challenge_pvp);
        declare_reducer!(d, CLIENT, crate::accounts::complete_guest_claim);
        declare_reducer!(d, CLIENT, crate::trading_session::confirm_trade_session);
        declare_reducer!(d, CLIENT, crate::raising::consume_crystalized_essence);
        declare_reducer!(d, CLIENT, crate::pvp::decline_challenge);
        declare_reducer!(d, CLIENT, crate::accounts::delete_account);
        declare_reducer!(d, CLIENT, crate::tactics::deploy_units);
        declare_reducer!(d, CLIENT, crate::npc::dismiss_dialogue);
        declare_reducer!(d, CLIENT, crate::world_binding::drop_world_binding);
        declare_reducer!(d, CLIENT, crate::movement::enqueue_move);
        declare_reducer!(d, CLIENT, crate::raising::essence_train);
        declare_reducer!(d, CLIENT, crate::evolution::evolve);
        declare_reducer!(d, CLIENT, crate::tactics::forfeit);
        declare_reducer!(d, CLIENT, crate::raising::heal_party);
        declare_reducer!(d, CLIENT, crate::movement::join_game);
        declare_reducer!(d, CLIENT, crate::trading_session::open_trade_session);
        declare_reducer!(d, CLIENT, crate::movement::release_move);
        declare_reducer!(d, CLIENT, crate::privacy::request_data_export);
        declare_reducer!(d, CLIENT, crate::economy::sell);
        declare_reducer!(d, CLIENT, crate::account_checks::set_host_identity);
        declare_reducer!(d, CLIENT, crate::monster_mgmt::set_nickname);
        declare_reducer!(d, CLIENT, crate::monster_mgmt::set_party_slot);
        declare_reducer!(d, CLIENT, crate::ranking::set_profile_name);
        declare_reducer!(d, CLIENT, crate::trading_session::set_trade_offer);
        declare_reducer!(d, CLIENT, crate::access::set_world_access);
        declare_reducer!(d, CLIENT, crate::world_binding::set_world_allowlist);
        declare_reducer!(d, CLIENT, crate::world_binding::set_world_names);
        declare_reducer!(d, CLIENT, crate::accounts::start_guest_claim);
        declare_reducer!(d, CLIENT, crate::tactics::submit_queue);
        declare_reducer!(d, CLIENT, crate::sync_content);
        declare_reducer!(d, CLIENT, crate::npc::talk);
        declare_reducer!(d, CLIENT, crate::raising::train);
        declare_reducer!(d, CLIENT, crate::world_binding::unbind_world_account);

        declare_reducer!(d, SCHEDULED, crate::accounts::guest_claim_reaper);
        declare_reducer!(d, SCHEDULED, crate::accounts::account_deletion_reaper);
        declare_reducer!(d, SCHEDULED, crate::movement::movement_tick);
        declare_reducer!(d, SCHEDULED, crate::observability::mr_heartbeat);
        declare_reducer!(d, SCHEDULED, crate::playtest::playtest_reaper);
        declare_reducer!(d, SCHEDULED, crate::privacy::export_bundle_reaper);
        declare_reducer!(d, SCHEDULED, crate::pvp::battle_challenge_reaper);
        declare_reducer!(d, SCHEDULED, crate::summary_reaper::battle_summary_reaper);
        declare_reducer!(d, SCHEDULED, crate::tactics::tactical_deadline_fire);
        declare_reducer!(d, SCHEDULED, crate::tactics::tactical_advance);
        declare_reducer!(d, SCHEDULED, crate::tactics::battle_gc);
        declare_reducer!(d, SCHEDULED, crate::trading_session::trade_session_reaper);

        declare_reducer!(d, LIFECYCLE, crate::init);
        declare_reducer!(d, LIFECYCLE, crate::on_connect);
        declare_reducer!(d, LIFECYCLE, crate::on_disconnect);

        #[cfg(feature = "dev_reducers")]
        declare_reducer!(d, DEV, crate::taming::grant_bait);
        #[cfg(feature = "dev_reducers")]
        declare_reducer!(d, DEV, crate::dev_clock::dev_expire_tactical_window);
        #[cfg(feature = "load_test_zones")]
        declare_reducer!(d, DEV, crate::load_dev::dev_place_in_load_zone);

        let mut seen: BTreeSet<&str> = BTreeSet::new();
        for (_, name) in &declared.parts {
            assert!(seen.insert(*name), "`{name}` is described twice");
        }

        let generated = super::admission_roster::generated_reducers();
        assert_eq!(
            names_of(&declared, CLIENT),
            generated,
            "the client-callable reducers the census describes (left) against the generated \
             bindings' reducers (right)"
        );
        let dev = names_of(&declared, DEV);
        assert!(
            dev.is_disjoint(&generated),
            "a dev-build reducer is in the generated bindings: {dev:?}"
        );

        // A scheduled table may run a procedure (the census gives it a procedure verdict and
        // pins it on its own); the reducers here are held against the scheduled functions that
        // are not procedures.
        let report = super::census::census(
            &super::census::real_sources().expect("real_sources must read the crate"),
            &super::census::classified_tables(),
            game_core::STATE_TRANSITION_OWNERS,
        )
        .expect("the real corpus must census cleanly");
        let procedures =
            report.names_with(|v| matches!(v, super::census::Verdict::Procedure { .. }));
        for procedure in ["recheck_account", "host_account_check"] {
            assert!(
                procedures.contains(procedure),
                "fixture: the census reads the scheduled procedure `{procedure}` as a procedure"
            );
        }
        let fx = fixture();
        let native = fx.module_def();
        let scheduled: BTreeSet<String> = native
            .schedules()
            .map(|section| {
                section
                    .iter()
                    .map(|s| s.function_name.to_string())
                    .filter(|name| !procedures.contains(name.as_str()))
                    .collect()
            })
            .unwrap_or_default();
        assert_eq!(
            names_of(&declared, SCHEDULED),
            scheduled,
            "the scheduled reducers the census describes (left) against the functions the \
             module's scheduled tables name that are not procedures (right)"
        );

        let def = declared.module.finish();
        let lifecycle: Vec<(String, String)> =
            def.lifecycle_reducers().map_or_else(Vec::new, |section| {
                section
                    .iter()
                    .map(|l| {
                        (
                            format!("{:?}", l.lifecycle_spec),
                            l.function_name.to_string(),
                        )
                    })
                    .collect()
            });
        let events: BTreeSet<&str> = lifecycle.iter().map(|(event, _)| event.as_str()).collect();
        assert_eq!(
            events,
            BTreeSet::from(["Init", "OnConnect", "OnDisconnect"]),
            "one described lifecycle reducer per lifecycle event: {lifecycle:?}"
        );
        assert_eq!(
            lifecycle.len(),
            3,
            "no lifecycle event has two reducers: {lifecycle:?}"
        );
        def
    }

    /// The `_`-separated name segments (compared without case) of an argument that would
    /// carry a password, its hash or a value derived from one.
    const PASSWORD_SEGMENTS: [&str; 14] = [
        "password",
        "passwd",
        "passphrase",
        "pass",
        "pwd",
        "pw",
        "salt",
        "hash",
        "digest",
        "secret",
        "phrase",
        "pin",
        "credential",
        "kdf",
    ];

    /// The words that mark such an argument wherever they stand in its name.
    const PASSWORD_WORDS: [&str; 5] = ["password", "passwd", "passphrase", "secret", "credential"];

    /// Every `reducer.argument` whose type holds text (a `String`, or an array of `u8`) at any
    /// depth, with what it carries and why that is no password and nothing derived from one.
    /// Every other argument the module declares carries numbers, flags, enums or identities.
    const TEXT_ARGUMENTS: [(&str, &str); 7] = [
        (
            "complete_guest_claim.code",
            "the 64-hex one-time code a guest's client minted at random for start_guest_claim, \
             presented again from the signed-in account; no person chooses or types it",
        ),
        (
            "join_game.name",
            "the display name a player shows the world",
        ),
        (
            "set_nickname.nickname",
            "the nickname a player gives one of their monsters, shown to other players",
        ),
        (
            "set_profile_name.name",
            "the name a player shows on the ladder",
        ),
        (
            "set_world_allowlist.accounts",
            "the account subjects the owner lets in under Allowlist: who may join, not how",
        ),
        (
            "set_world_names.names",
            "the names this world answers to, one of which a ticket must be issued for",
        ),
        (
            "start_guest_claim.code",
            "the 64-hex one-time code a guest's client mints at random so a signed-in account \
             can claim the guest's game data later; no person chooses or types it",
        ),
    ];

    /// Every reducer of `def`, by name, with its arguments.
    fn functions(def: &RawModuleDefV10) -> Vec<(String, &ProductType)> {
        def.reducers()
            .unwrap_or_else(|| panic!("the census definition carries no Reducers section"))
            .iter()
            .map(|r| (r.source_name.to_string(), &r.params))
            .collect()
    }

    /// `ty` with one `Ref` followed through the typespace.
    fn resolve<'a>(ts: &'a Typespace, ty: &'a AlgebraicType) -> &'a AlgebraicType {
        match ty {
            AlgebraicType::Ref(r) => &ts[*r],
            other => other,
        }
    }

    /// Whether `ty` holds a `String` or an array of `u8` anywhere inside it: through every
    /// product field, sum variant (an option's included) and array element, and through every
    /// `Ref`, each followed once.
    fn holds_text(ts: &Typespace, ty: &AlgebraicType, seen: &mut Vec<AlgebraicTypeRef>) -> bool {
        match ty {
            AlgebraicType::String => true,
            AlgebraicType::Array(array) => {
                matches!(*array.elem_ty, AlgebraicType::U8) || holds_text(ts, &array.elem_ty, seen)
            }
            AlgebraicType::Product(product) => product
                .elements
                .iter()
                .any(|element| holds_text(ts, &element.algebraic_type, seen)),
            AlgebraicType::Sum(sum) => sum
                .variants
                .iter()
                .any(|variant| holds_text(ts, &variant.algebraic_type, seen)),
            AlgebraicType::Ref(r) => {
                if seen.contains(r) {
                    return false;
                }
                seen.push(*r);
                holds_text(ts, &ts[*r], seen)
            }
            _ => false,
        }
    }

    /// Whether an argument named `name` is named for a password, its hash or a value derived
    /// from one: a `_`-separated segment of the name (without case) is one of
    /// [`PASSWORD_SEGMENTS`], or the name holds one of [`PASSWORD_WORDS`].
    fn named_for_a_password(name: &str) -> bool {
        let lower = name.to_ascii_lowercase();
        lower
            .split('_')
            .any(|segment| PASSWORD_SEGMENTS.contains(&segment))
            || PASSWORD_WORDS.iter().any(|word| lower.contains(*word))
    }

    /// No reducer named `admit` is declared: the generated bindings carry none, and the census
    /// describes none.
    ///
    /// kills: the door reducer `admit(who, password)` kept in the module.
    #[test]
    fn no_reducer_named_admit_is_declared_lpw20_1() {
        let generated = super::admission_roster::generated_reducers();
        assert!(
            !generated.contains("admit"),
            "the generated bindings carry `admit`, the door that takes a joiner's password"
        );
        let def = the_module();
        let names: BTreeSet<String> = functions(&def).into_iter().map(|(name, _)| name).collect();
        assert!(
            names.contains("set_world_access"),
            "fixture: the census reaches the access reducer"
        );
        assert!(!names.contains("admit"), "the census describes `admit`");
    }

    /// `set_world_access` takes exactly `rule` (a `Ref` to the `WorldAccessRule` sum, whose
    /// variants `Open`, `Password` and `Allowlist` carry nothing) and then `admit` (an array
    /// of `Identity`).
    ///
    /// kills: a `password` argument on `set_world_access`, optional or not, in any position; a
    /// rule variant that carries a value; the admit list re-typed.
    #[test]
    fn set_world_access_takes_the_rule_and_the_admit_list_only_lpw20_1() {
        let def = the_module();
        let ts = def
            .typespace()
            .unwrap_or_else(|| panic!("the census definition carries no typespace"));
        let Some((_, params)) = functions(&def)
            .into_iter()
            .find(|(name, _)| name == "set_world_access")
        else {
            panic!("`set_world_access` is not declared")
        };
        let names: Vec<&str> = params
            .elements
            .iter()
            .map(|e| e.name.as_deref().unwrap_or(""))
            .collect();
        assert_eq!(
            names,
            ["rule", "admit"],
            "set_world_access's arguments, in order"
        );

        let AlgebraicType::Ref(rule_ref) = &params.elements[0].algebraic_type else {
            panic!(
                "`rule` is not a typespace Ref: {:?}",
                params.elements[0].algebraic_type
            )
        };
        let declared = def
            .types()
            .and_then(|types| types.iter().find(|t| t.ty == *rule_ref))
            .map(|t| t.source_name.source_name.to_string());
        assert_eq!(
            declared.as_deref(),
            Some("WorldAccessRule"),
            "`rule` is the WorldAccessRule type"
        );
        let AlgebraicType::Sum(sum) = &ts[*rule_ref] else {
            panic!("WorldAccessRule is not a sum: {:?}", ts[*rule_ref])
        };
        let variants: Vec<&str> = sum
            .variants
            .iter()
            .map(|v| v.name.as_deref().unwrap_or(""))
            .collect();
        assert_eq!(variants, ["Open", "Password", "Allowlist"]);
        assert!(
            sum.variants.iter().all(|v| v.algebraic_type.is_unit()),
            "no rule variant carries a value"
        );

        let AlgebraicType::Array(admit) = resolve(ts, &params.elements[1].algebraic_type) else {
            panic!(
                "`admit` is not an array: {:?}",
                params.elements[1].algebraic_type
            )
        };
        assert!(
            resolve(ts, &admit.elem_ty).is_identity(),
            "`admit` is an array of Identity: {:?}",
            admit.elem_ty
        );
    }

    /// No argument of any declared reducer is named for a password, a salt, a hash or another
    /// value derived from one.
    ///
    /// kills: `admit(who, password)` kept; a `password`, `salt`, `hash`, `pw` or `kdf`
    /// argument on any reducer, client-callable or private.
    #[test]
    fn no_reducer_argument_is_named_for_a_password_lpw20_1() {
        let def = the_module();
        let mut named: Vec<String> = Vec::new();
        for (function, params) in functions(&def) {
            for element in params.elements.iter() {
                let name = element.name.as_deref().unwrap_or("");
                if named_for_a_password(name) {
                    named.push(format!("{function}.{name}"));
                }
            }
        }
        assert!(
            named.is_empty(),
            "arguments named for a password or a value derived from one: {named:?}"
        );
    }

    /// The set of `reducer.argument` whose type, read through the typespace at any depth,
    /// holds a `String` or an array of `u8` is exactly [`TEXT_ARGUMENTS`], each row with a
    /// basis.
    ///
    /// kills: `admit.password` or `set_world_access.password` kept; a new text argument on any
    /// reducer, client-callable or private, under any name, that nobody reviewed for carrying
    /// a password or a value derived from one; a text argument hidden in a struct, an enum, an
    /// array or an option.
    #[test]
    fn the_text_arguments_are_exactly_the_reviewed_roster_lpw20_1() {
        for (argument, basis) in TEXT_ARGUMENTS {
            assert!(
                !basis.trim().is_empty(),
                "the roster row `{argument}` has no basis"
            );
        }
        let want: BTreeSet<&str> = TEXT_ARGUMENTS
            .iter()
            .map(|(argument, _)| *argument)
            .collect();
        assert_eq!(
            want.len(),
            TEXT_ARGUMENTS.len(),
            "a roster row is listed twice"
        );
        let def = the_module();
        let ts = def
            .typespace()
            .unwrap_or_else(|| panic!("the census definition carries no typespace"));
        let mut found: BTreeSet<String> = BTreeSet::new();
        for (function, params) in functions(&def) {
            for element in params.elements.iter() {
                if holds_text(ts, &element.algebraic_type, &mut Vec::new()) {
                    let name = element.name.as_deref().unwrap_or("");
                    found.insert(format!("{function}.{name}"));
                }
            }
        }
        let got: BTreeSet<&str> = found.iter().map(String::as_str).collect();
        assert_eq!(
            got, want,
            "the arguments that carry text (left) against the reviewed roster (right)"
        );
    }
}

// ---------------------------------------------------------------------------
// The `spacetimedb` crate's `unstable` feature in the native test build
// ---------------------------------------------------------------------------

/// The workspace's `spacetimedb` dependency turns on the crate's `unstable` feature. The module
/// uses nothing the feature gates; the generated-definition check refuses the HTTP handlers, HTTP
/// routes and row filters it makes declarable.
mod lpw34_7_unstable {
    /// `spacetimedb::http::HandlerContext` (`vendor/spacetimedb/src/http.rs`) and
    /// `spacetimedb::Filter` (`vendor/spacetimedb/src/lib.rs`) are defined only under the crate's
    /// `#[cfg(feature = "unstable")]`, so this test compiles only when the native test build has
    /// the feature on, and a passing run is the test binary linked with it.
    ///
    /// kills: the workspace's `spacetimedb` dependency without `features = ["unstable"]`.
    #[test]
    fn the_crates_unstable_api_is_compiled_into_the_native_test_build() {
        let handler_context = std::any::type_name::<spacetimedb::http::HandlerContext>();
        assert!(
            handler_context.ends_with("::HandlerContext"),
            "the type name of spacetimedb::http::HandlerContext is {handler_context}"
        );
        let filter = std::any::type_name::<spacetimedb::Filter>();
        assert!(
            filter.ends_with("::Filter"),
            "the type name of spacetimedb::Filter is {filter}"
        );
    }
}

// ---------------------------------------------------------------------------
// The consolidated schema, read from the generated module definition
// ---------------------------------------------------------------------------

/// The module's generated definition declares none of the 1v1 action, wild-battle and deadline
/// tables, no attestation binding and no trade offer, schedules neither a deadline reaper nor a
/// trade-offer reaper, carries `player` and `world_access` with exactly the columns the
/// consolidated schema names, and holds exactly the tables, views, reducers and procedures
/// listed here.
mod consolidated_schema {
    use crate::native_host_tests::fixture;
    use spacetimedb::sats::AlgebraicType;
    use spacetimedb::spacetimedb_lib::db::raw_def::v10::RawModuleDefV10;
    use std::collections::BTreeSet;

    /// The source names of the tables `def` declares.
    fn table_names(def: &RawModuleDefV10) -> BTreeSet<String> {
        def.tables()
            .unwrap_or_else(|| panic!("the generated module def carries no Tables section"))
            .iter()
            .map(|t| t.source_name.to_string())
            .collect()
    }

    /// The column names of `table`'s row, in declared order.
    fn columns_of(def: &RawModuleDefV10, table: &str) -> Vec<String> {
        let ts = def
            .typespace()
            .unwrap_or_else(|| panic!("the generated module def carries no typespace"));
        let tables = def
            .tables()
            .unwrap_or_else(|| panic!("the generated module def carries no Tables section"));
        let Some(t) = tables.iter().find(|t| &*t.source_name == table) else {
            panic!("`{table}` is not in the generated module def")
        };
        let AlgebraicType::Product(row) = &ts[t.product_type_ref] else {
            panic!("`{table}`'s row type is not a product")
        };
        row.elements
            .iter()
            .map(|e| e.name.as_deref().unwrap_or("").to_string())
            .collect()
    }

    /// The generated table list holds no `battle_action`, `battle_wild` or
    /// `pvp_deadline_schedule`, and holds the live battle tables beside them.
    ///
    /// kills: any of the three tables left declared; `battle_wild_unit` dropped with
    /// `battle_wild`; a table listing that reads empty.
    #[test]
    fn the_generated_tables_hold_none_of_the_three_dropped_tables_lpw32_1() {
        let fx = fixture();
        let names = table_names(&fx.module_def());
        for live in [
            "battle_wild_unit",
            "battle",
            "battle_challenge",
            "move_intent",
        ] {
            assert!(
                names.contains(live),
                "fixture: `{live}` is a generated table (the listing is the module's)"
            );
        }
        for gone in ["battle_action", "battle_wild", "pvp_deadline_schedule"] {
            assert!(
                !names.contains(gone),
                "the generated module def declares the table `{gone}`"
            );
        }
    }

    /// No scheduled table runs `pvp_deadline_reaper` and no schedule sits on a table named
    /// `pvp_deadline_schedule`, while `battle_challenge_reaper` stays scheduled; the generated
    /// bindings' reducer roster holds no `pvp_deadline_reaper` and does hold `join_game`.
    ///
    /// kills: the deadline schedule table kept; the reaper kept as a client-callable reducer
    /// once its schedule table goes; a schedule listing that reads empty.
    #[test]
    fn no_schedule_and_no_reducer_runs_the_pvp_deadline_reaper_lpw32_1() {
        let fx = fixture();
        let def = fx.module_def();
        let schedules = def
            .schedules()
            .unwrap_or_else(|| panic!("the generated module def carries no Schedules section"));
        let functions: BTreeSet<String> = schedules
            .iter()
            .map(|s| s.function_name.to_string())
            .collect();
        let tables: BTreeSet<String> = schedules.iter().map(|s| s.table_name.to_string()).collect();
        assert!(
            functions.contains("battle_challenge_reaper"),
            "fixture: `battle_challenge_reaper` is scheduled; the schedules are {functions:?}"
        );
        assert!(
            !functions.contains("pvp_deadline_reaper"),
            "a scheduled table runs `pvp_deadline_reaper`"
        );
        assert!(
            !tables.contains("pvp_deadline_schedule"),
            "a schedule sits on the table `pvp_deadline_schedule`"
        );

        let reducers = super::admission_roster::generated_reducers();
        assert!(
            reducers.contains("join_game"),
            "fixture: the generated bindings carry `join_game`"
        );
        assert!(
            !reducers.contains("pvp_deadline_reaper"),
            "the generated bindings carry `pvp_deadline_reaper` as a client-callable reducer"
        );
    }

    /// `player`'s generated columns are exactly `identity`, `entity_id`, `name`, `online`,
    /// `discriminator`, `lead_level`, in that order.
    ///
    /// kills: `last_input_seq` kept on `player`; a column reordered or dropped in passing.
    #[test]
    fn the_player_table_has_exactly_its_six_columns_in_order_lpw32_1() {
        let fx = fixture();
        assert_eq!(
            columns_of(&fx.module_def(), "player"),
            [
                "identity",
                "entity_id",
                "name",
                "online",
                "discriminator",
                "lead_level"
            ],
            "`player`'s generated columns, in order"
        );
    }

    /// `world_access`'s generated columns are exactly `id`, `rule`, in that order.
    ///
    /// kills: `password_salt` or `password_hash` kept on `world_access`.
    #[test]
    fn the_world_access_table_has_exactly_the_id_and_rule_columns_lpw32_1() {
        let fx = fixture();
        assert_eq!(
            columns_of(&fx.module_def(), "world_access"),
            ["id", "rule"],
            "`world_access`'s generated columns, in order"
        );
    }

    /// The definition's named types hold none of `BattleAction`, `BattleWild`,
    /// `PvpDeadlineSchedule` or `PvpAction`, and hold `BattleWildUnit`.
    ///
    /// kills: a row type of a dropped table left reachable; the 1v1 action type left in a
    /// column; a types listing that reads empty.
    #[test]
    fn the_named_types_hold_none_of_the_dropped_row_and_action_types_lpw32_1() {
        let fx = fixture();
        let def = fx.module_def();
        let types: BTreeSet<String> = def
            .types()
            .unwrap_or_else(|| panic!("the generated module def carries no Types section"))
            .iter()
            .map(|t| t.source_name.source_name.to_string())
            .collect();
        assert!(
            types.contains("BattleWildUnit"),
            "fixture: `BattleWildUnit` is a named type; the types are {types:?}"
        );
        for gone in [
            "BattleAction",
            "BattleWild",
            "PvpDeadlineSchedule",
            "PvpAction",
        ] {
            assert!(
                !types.contains(gone),
                "the generated module def names the type `{gone}`"
            );
        }
    }

    /// The source names of the views `def` declares.
    fn view_names(def: &RawModuleDefV10) -> BTreeSet<String> {
        def.views()
            .unwrap_or_else(|| panic!("the generated module def carries no Views section"))
            .iter()
            .map(|v| v.source_name.to_string())
            .collect()
    }

    /// The generated definition holds no `world_binding` or `world_bind_nonce` table, no
    /// `my_world_binding` or `my_bind_nonce` view and neither table's row type, and the
    /// generated bindings carry none of the two nonce and two bind reducers. Each listing holds
    /// a live name beside them.
    ///
    /// kills: either table, view or row type left declared; a nonce or bind reducer left
    /// client-callable; a listing that reads empty.
    #[test]
    fn the_generated_definition_holds_no_binding_table_view_or_reducer_lpw33_1() {
        let fx = fixture();
        let def = fx.module_def();
        let types: BTreeSet<String> = def
            .types()
            .unwrap_or_else(|| panic!("the generated module def carries no Types section"))
            .iter()
            .map(|t| t.source_name.source_name.to_string())
            .collect();
        for (kind, names, live, gone) in [
            (
                "table",
                table_names(&def),
                "world_account",
                &["world_binding", "world_bind_nonce"][..],
            ),
            (
                "view",
                view_names(&def),
                "my_world_account",
                &["my_world_binding", "my_bind_nonce"][..],
            ),
            (
                "reducer",
                super::admission_roster::generated_reducers(),
                "unbind_world_account",
                &[
                    "request_bind_nonce",
                    "request_bind_nonce_for",
                    "bind_world_account",
                    "bind_world_account_for",
                ][..],
            ),
            (
                "type",
                types,
                "WorldAccount",
                &["WorldBinding", "WorldBindNonce"][..],
            ),
        ] {
            assert!(
                names.contains(live),
                "fixture: `{live}` is a generated {kind}; the listing is {names:?}"
            );
            let held: Vec<&str> = gone
                .iter()
                .copied()
                .filter(|name| names.contains(*name))
                .collect();
            assert!(
                held.is_empty(),
                "the generated definition holds the {kind}s {held:?}"
            );
        }
    }

    /// The generated definition holds the world's own tables, views and reducers that stand
    /// beside the account checks, 73 tables and 19 views in all; the generated bindings carry
    /// 42 client-callable reducers and exactly the procedures `check_account` and
    /// `check_account_for`.
    ///
    /// kills: a live table, view, reducer or procedure dropped with the binding; the unbind or
    /// the owner's drop dropped with the bind reducers; one added in passing.
    #[test]
    fn the_generated_definition_keeps_every_other_table_view_reducer_and_procedure_lpw33_1() {
        let fx = fixture();
        let def = fx.module_def();
        for (kind, names, live, count) in [
            (
                "table",
                table_names(&def),
                &[
                    "world_name",
                    "world_allowlist",
                    "world_account",
                    "world_access",
                    "world_admission",
                    "recheck_schedule",
                ][..],
                73,
            ),
            (
                "view",
                view_names(&def),
                &["my_world_account", "my_world_move"][..],
                19,
            ),
            (
                "reducer",
                super::admission_roster::generated_reducers(),
                &[
                    "set_world_names",
                    "set_world_allowlist",
                    "unbind_world_account",
                    "drop_world_binding",
                ][..],
                42,
            ),
        ] {
            for name in live {
                assert!(
                    names.contains(*name),
                    "`{name}` is a generated {kind}; the listing is {names:?}"
                );
            }
            assert_eq!(
                names.len(),
                count,
                "the number of generated {kind}s; the listing is {names:?}"
            );
        }
        assert_eq!(
            super::admission_roster::generated_procedures(),
            BTreeSet::from(["check_account".to_string(), "check_account_for".to_string()]),
            "the generated client-callable procedures"
        );
    }

    /// Every table the module declares.
    const TABLES: [&str; 73] = [
        "account",
        "account_deletion_reaper_schedule",
        "battle",
        "battle_challenge",
        "battle_challenge_reaper_schedule",
        "battle_clock",
        "battle_deploy",
        "battle_event",
        "battle_gc_sched",
        "battle_queue",
        "battle_secret",
        "battle_summary",
        "battle_summary_reaper_schedule",
        "battle_tactical",
        "battle_unit",
        "battle_wild_unit",
        "character",
        "config",
        "encounter",
        "encounter_budget",
        "evolution_path",
        "export_bundle",
        "export_bundle_reaper_schedule",
        "guest_claim",
        "guest_claim_reaper_schedule",
        "heal_cooldown",
        "heal_location_row",
        "host_check_schedule",
        "inventory",
        "item_row",
        "last_position",
        "leaderboard_top",
        "module_info",
        "monster",
        "monster_pub",
        "move_event",
        "move_intent",
        "movement_tick_schedule",
        "mr_heartbeat_schedule",
        "npc",
        "pending_evolution_notice",
        "player",
        "player_conversation",
        "player_dialogue_state",
        "player_formation",
        "player_handle",
        "player_quest",
        "player_session",
        "player_wallet",
        "playtest_event",
        "playtest_reaper_schedule",
        "profile",
        "recheck_schedule",
        "shop_item_row",
        "shop_row",
        "skill_row",
        "species_row",
        "tactical_advance_sched",
        "tactical_deadline_sched",
        "trade_session",
        "trade_session_reaper_schedule",
        "trade_session_snapshot",
        "type_relation_row",
        "world_access",
        "world_account",
        "world_admission",
        "world_admission_attempt",
        "world_allowlist",
        "world_check_budget",
        "world_egress",
        "world_move",
        "world_name",
        "zone_def",
    ];

    /// Every view the module declares.
    const VIEWS: [&str; 19] = [
        "my_account",
        "my_battle",
        "my_battle_clock",
        "my_battle_deploy",
        "my_battle_events",
        "my_battle_queue",
        "my_battle_units",
        "my_conversation",
        "my_export_bundle",
        "my_formation",
        "my_inventory",
        "my_monster_pub",
        "my_pending_evolution_notices",
        "my_player_quest",
        "my_tactical_battle",
        "my_trade_session",
        "my_wallet",
        "my_world_account",
        "my_world_move",
    ];

    /// Every client-callable reducer the module declares.
    const CLIENT_REDUCERS: [&str; 42] = [
        "accept_challenge",
        "ack_evolution_notices",
        "advance_dialogue",
        "buy",
        "cancel_account_deletion",
        "cancel_challenge",
        "cancel_queue",
        "cancel_trade_session",
        "care",
        "challenge_pvp",
        "complete_guest_claim",
        "confirm_trade_session",
        "consume_crystalized_essence",
        "decline_challenge",
        "delete_account",
        "deploy_units",
        "dismiss_dialogue",
        "drop_world_binding",
        "enqueue_move",
        "essence_train",
        "evolve",
        "forfeit",
        "heal_party",
        "join_game",
        "open_trade_session",
        "release_move",
        "request_data_export",
        "sell",
        "set_host_identity",
        "set_nickname",
        "set_party_slot",
        "set_profile_name",
        "set_trade_offer",
        "set_world_access",
        "set_world_allowlist",
        "set_world_names",
        "start_guest_claim",
        "submit_queue",
        "sync_content",
        "talk",
        "train",
        "unbind_world_account",
    ];

    /// Every reducer a scheduled table runs.
    const SCHEDULED_REDUCERS: [&str; 12] = [
        "account_deletion_reaper",
        "battle_challenge_reaper",
        "battle_gc",
        "battle_summary_reaper",
        "export_bundle_reaper",
        "guest_claim_reaper",
        "movement_tick",
        "mr_heartbeat",
        "playtest_reaper",
        "tactical_advance",
        "tactical_deadline_fire",
        "trade_session_reaper",
    ];

    /// Every procedure a scheduled table runs.
    const SCHEDULED_PROCEDURES: [&str; 2] = ["host_account_check", "recheck_account"];

    /// Every lifecycle reducer.
    const LIFECYCLE_REDUCERS: [&str; 3] = ["init", "on_connect", "on_disconnect"];

    /// The reducers only a dev build declares, whether or not this build has their feature.
    const DEV_REDUCERS: [&str; 3] = [
        "dev_expire_tactical_window",
        "dev_place_in_load_zone",
        "grant_bait",
    ];

    fn set_of(lists: &[&[&str]]) -> BTreeSet<String> {
        lists
            .iter()
            .flat_map(|list| list.iter())
            .map(|name| (*name).to_string())
            .collect()
    }

    /// The functions `def`'s scheduled tables run.
    fn scheduled_functions(def: &RawModuleDefV10) -> BTreeSet<String> {
        def.schedules()
            .unwrap_or_else(|| panic!("the generated module def carries no Schedules section"))
            .iter()
            .map(|s| s.function_name.to_string())
            .collect()
    }

    /// Every reducer the crate declares, client-callable, scheduled, lifecycle and dev alike.
    fn declared_reducers() -> BTreeSet<String> {
        super::census::census(
            &super::census::real_sources().expect("real_sources must read the crate"),
            &super::census::classified_tables(),
            game_core::STATE_TRANSITION_OWNERS,
        )
        .expect("the real corpus must census cleanly")
        .names_with(|v| !matches!(v, super::census::Verdict::Procedure { .. }))
        .into_iter()
        .map(str::to_string)
        .collect()
    }

    /// The module holds no `trade_offer` or `trade_offer_reaper_schedule` table (generated,
    /// classified by the lifecycle manifest or readable by a client), none of the reducers
    /// `propose_trade`, `respond_trade`, `confirm_trade`, `cancel_trade` and
    /// `trade_offer_reaper` (declared, client-callable or scheduled) and none of the named types
    /// `TradeOffer`, `TradeOfferReaperSchedule` and `TradeStatus`. Each listing holds its live
    /// trade-session name beside them.
    ///
    /// kills: either table or its manifest entry left; any of the five reducers left declared,
    /// the scheduler-only reaper included; a schedule that runs the reaper; an offer type left
    /// reachable; a listing that reads empty.
    #[test]
    fn the_generated_definition_holds_no_trade_offer_table_or_reducer_lpw51_1() {
        const GONE_TABLES: &[&str] = &["trade_offer", "trade_offer_reaper_schedule"];
        const GONE_REDUCERS: &[&str] = &[
            "propose_trade",
            "respond_trade",
            "confirm_trade",
            "cancel_trade",
            "trade_offer_reaper",
        ];
        let fx = fixture();
        let def = fx.module_def();
        let types: BTreeSet<String> = def
            .types()
            .unwrap_or_else(|| panic!("the generated module def carries no Types section"))
            .iter()
            .map(|t| t.source_name.source_name.to_string())
            .collect();
        let classified: BTreeSet<String> = crate::schema::DATA_LIFECYCLE_MANIFEST
            .iter()
            .map(|entry| entry.table.to_string())
            .collect();
        let mut held: Vec<String> = Vec::new();
        for (kind, names, live, gone) in [
            (
                "generated table",
                table_names(&def),
                "trade_session",
                GONE_TABLES,
            ),
            (
                "lifecycle manifest table",
                classified,
                "trade_session",
                GONE_TABLES,
            ),
            (
                "client-readable table",
                super::admission_roster::generated_client_tables(),
                "my_trade_session",
                GONE_TABLES,
            ),
            (
                "declared reducer",
                declared_reducers(),
                "trade_session_reaper",
                GONE_REDUCERS,
            ),
            (
                "client-callable reducer",
                super::admission_roster::generated_reducers(),
                "open_trade_session",
                GONE_REDUCERS,
            ),
            (
                "scheduled function",
                scheduled_functions(&def),
                "trade_session_reaper",
                GONE_REDUCERS,
            ),
            (
                "named type",
                types,
                "TradeSession",
                &["TradeOffer", "TradeOfferReaperSchedule", "TradeStatus"][..],
            ),
        ] {
            assert!(
                names.contains(live),
                "fixture: `{live}` is a {kind}; the listing is {names:?}"
            );
            held.extend(
                gone.iter()
                    .filter(|name| names.contains(**name))
                    .map(|name| format!("{kind} {name}")),
            );
        }
        assert!(held.is_empty(), "the module still holds: {held:?}");
    }

    /// The module holds exactly [`TABLES`] and [`VIEWS`] in its generated definition, exactly
    /// [`CLIENT_REDUCERS`], [`SCHEDULED_REDUCERS`], [`LIFECYCLE_REDUCERS`] and [`DEV_REDUCERS`]
    /// as reducers, and exactly the client-callable procedures `check_account` and
    /// `check_account_for`; its scheduled tables run exactly [`SCHEDULED_REDUCERS`] and
    /// [`SCHEDULED_PROCEDURES`]; its lifecycle manifest classifies exactly [`TABLES`].
    ///
    /// kills: a live table, view, reducer or procedure dropped with the trade offer; one added
    /// in passing; a trade-session table or reducer taken for a trade-offer one; a live table
    /// that lost its manifest entry or its schedule.
    #[test]
    fn the_generated_definition_keeps_every_other_table_view_reducer_and_procedure_lpw51_1() {
        let fx = fixture();
        let def = fx.module_def();
        let classified: BTreeSet<String> = crate::schema::DATA_LIFECYCLE_MANIFEST
            .iter()
            .map(|entry| entry.table.to_string())
            .collect();
        for (kind, got, want) in [
            ("generated tables", table_names(&def), set_of(&[&TABLES])),
            ("lifecycle manifest tables", classified, set_of(&[&TABLES])),
            ("generated views", view_names(&def), set_of(&[&VIEWS])),
            (
                "client-callable reducers",
                super::admission_roster::generated_reducers(),
                set_of(&[&CLIENT_REDUCERS]),
            ),
            (
                "scheduled functions",
                scheduled_functions(&def),
                set_of(&[&SCHEDULED_REDUCERS, &SCHEDULED_PROCEDURES]),
            ),
            (
                "declared reducers",
                declared_reducers(),
                set_of(&[
                    &CLIENT_REDUCERS,
                    &SCHEDULED_REDUCERS,
                    &LIFECYCLE_REDUCERS,
                    &DEV_REDUCERS,
                ]),
            ),
            (
                "client-callable procedures",
                super::admission_roster::generated_procedures(),
                set_of(&[&["check_account", "check_account_for"]]),
            ),
        ] {
            let missing: Vec<&String> = want.difference(&got).collect();
            let extra: Vec<&String> = got.difference(&want).collect();
            assert!(
                missing.is_empty() && extra.is_empty(),
                "the {kind}: missing {missing:?}, unexpected {extra:?}"
            );
        }
    }
}
