import path from "node:path";

/**
 * Conservative TypeScript/JavaScript framework fact extractors.
 * Facts are syntax-backed candidates with explicit evidence and confidence;
 * these adapters do not execute application code.
 */
const SECRET_KEY = /(secret|password|passwd|token|api[_-]?key|private[_-]?key|credential|client[_-]?secret)/i;
const clean = (value) => String(value || "").trim().replace(/^['"`]|['"`]$/g, "");
const literal = (ts, node) => {
  if (!node) return null;
  if (ts.isStringLiteralLike(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return null;
};
const propertyName = (ts, node) => {
  if (!node) return null;
  if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) return node.text;
  return literal(ts, node);
};
const decoratorName = (ts, decorator) => {
  let expression = decorator.expression;
  if (ts.isCallExpression(expression)) expression = expression.expression;
  return ts.isIdentifier(expression) ? expression.text : ts.isPropertyAccessExpression(expression) ? expression.name.text : null;
};
const decoratorArg = (ts, decorator) => ts.isCallExpression(decorator.expression) ? literal(ts, decorator.expression.arguments[0]) : null;
const decoratorsOf = (ts, node) => {
  try { return ts.canHaveDecorators(node) ? ts.getDecorators(node) || [] : []; } catch { return []; }
};
const lineOf = (sourceFile, node) => sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
const typeHint = (node, sourceFile) => {
  if (!node) return null;
  const value = node.getText(sourceFile).slice(0, 160);
  return value && !SECRET_KEY.test(value) ? value : null;
};
const fact = (kind, value, file, line, framework, extra = {}) => ({
  kind, value, file, line, framework,
  evidence: "typescript_ast_framework_pattern",
  confidence: "medium",
  ...extra
});

export function extractStaticDataFlows(ts, sourceFile, rel, options = {}) {
  const flows = [];
  const validationFacts = [];
  const functionKinds = new Set([
    ts.SyntaxKind.FunctionDeclaration, ts.SyntaxKind.FunctionExpression,
    ts.SyntaxKind.ArrowFunction, ts.SyntaxKind.MethodDeclaration,
    ts.SyntaxKind.Constructor, ts.SyntaxKind.GetAccessor, ts.SyntaxKind.SetAccessor
  ]);
  const sourceDecorators = new Set(["Body", "Query", "Param", "Headers"]);
  const sinkNames = new Set(["query", "queryRaw", "execute", "exec", "execSync", "spawn", "spawnSync", "eval"]);
  const isFunctionLike = (node) => functionKinds.has(node.kind);
  const line = (node) => sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
  const functionName = (fn) => fn.name?.text || (ts.isVariableDeclaration(fn.parent) && ts.isIdentifier(fn.parent.name) ? fn.parent.name.text : ts.isMethodDeclaration(fn) && ts.isIdentifier(fn.name) ? fn.name.text : null);
  const functionsByName = new Map();
  const collectFunctions = (node) => {
    if (isFunctionLike(node) && node.body) {
      const name = functionName(node);
      if (name) functionsByName.set(name, functionsByName.has(name) ? null : node);
    }
    ts.forEachChild(node, collectFunctions);
  };
  collectFunctions(sourceFile);
  const analyzedStates = new Set();
  const identifierNames = (node, result = new Set()) => {
    if (!node) return result;
    if (ts.isIdentifier(node)) result.add(node.text);
    ts.forEachChild(node, (child) => identifierNames(child, result));
    return result;
  };
  const receiverText = (expression) => ts.isPropertyAccessExpression(expression)
    ? expression.expression.getText(sourceFile).toLowerCase() : "";
  const sourceKind = (expression, requestNames) => {
    if (ts.isPropertyAccessExpression(expression)) {
      const text = expression.getText(sourceFile).replace(/\\s/g, "");
      if (/^(?:req|request|ctx|context)\\.(?:body|query|params|headers)(?:\\.|$)/i.test(text) ||
          [...requestNames].some((name) => new RegExp("^" + name + "\\.(?:body|query|params|headers)(?:\\.|$)", "i").test(text))) {
        return { kind: "http_request_input", file: rel, expression: text.slice(0, 100) };
      }
    }
    return null;
  };
  const visitFunction = (fn, propagatedParameters = [], depth = 0, callStack = new Set()) => {
    if (!fn.body || depth > 4) return;
    const functionKey = path.resolve(fn.getSourceFile().fileName) + ":" + fn.pos;
    const stateKey = functionKey + ":" + propagatedParameters.map((flow) => flow ? flow.sources.map((source) => source.file + ":" + source.line).join(",") + ":" + flow.validated : "-").join("|");
    if (analyzedStates.has(stateKey)) return;
    analyzedStates.add(stateKey);
    const tainted = new Map();
    const requestNames = new Set();
    for (let index = 0; index < (fn.parameters || []).length; index++) {
      const parameter = fn.parameters[index];
      const inherited = propagatedParameters[index];
      if (inherited) for (const name of identifierNames(parameter.name)) tainted.set(name, { sources: inherited.sources.map((source) => ({ ...source })), validated: inherited.validated, validationEvidence: inherited.validationEvidence || null });
      const decorators = ts.canHaveDecorators(parameter) ? (ts.getDecorators(parameter) || []) : [];
      const names = decorators.map((decorator) => {
        let expression = decorator.expression;
        if (ts.isCallExpression(expression)) expression = expression.expression;
        return ts.isIdentifier(expression) ? expression.text : ts.isPropertyAccessExpression(expression) ? expression.name.text : "";
      });
      if (names.some((name) => sourceDecorators.has(name))) {
        for (const name of identifierNames(parameter.name)) {
          tainted.set(name, { sources: [{ kind: "framework_request_parameter", file: rel, line: line(parameter), expression: name }], validated: false });
          requestNames.add(name);
        }
      } else if (ts.isIdentifier(parameter.name) && /^(req|request|ctx|context)$/i.test(parameter.name.text)) {
        requestNames.add(parameter.name.text);
      }
    }
    const cloneFlow = (flow) => ({ sources: flow.sources.map((source) => ({ ...source })), validated: flow.validated, validationEvidence: flow.validationEvidence || null });
    const flowFor = (expression) => {
      if (ts.isConditionalExpression(expression)) {
        const branches = [flowFor(expression.whenTrue), flowFor(expression.whenFalse)].filter(Boolean);
        if (!branches.length) return null;
        const merged = {
          sources: [],
          validated: branches.every((item) => item.validated),
          validationEvidence: null
        };
        for (const item of branches) {
          for (const source of item.sources) {
            if (!merged.sources.some((existing) => existing.line === source.line && existing.expression === source.expression)) merged.sources.push({ ...source });
          }
        }
        if (merged.validated) merged.validationEvidence = [...new Set(branches.map((item) => item.validationEvidence).filter(Boolean))].join(",") || null;
        return merged;
      }
      if (ts.isCallExpression(expression)) {
        const parser = expression.expression;
        const parserName = ts.isPropertyAccessExpression(parser) ? parser.name.text : "";
        const parserReceiver = receiverText(parser);
        if (["parse", "parseAsync"].includes(parserName) && /(schema|validator|zod)/i.test(parserReceiver) && expression.arguments[0]) {
          const parsedInput = flowFor(expression.arguments[0]);
          if (parsedInput) return { ...cloneFlow(parsedInput), validated: true, validationEvidence: "schema_parse_return_value" };
        }
      }
      const direct = sourceKind(expression, requestNames);
      if (direct) return { sources: [{ ...direct, line: line(expression) }], validated: false, validationEvidence: null };
      if (ts.isPropertyAccessExpression(expression) || ts.isElementAccessExpression(expression)) {
        const propertyFlow = tainted.get(expression.getText(sourceFile));
        if (propertyFlow) return cloneFlow(propertyFlow);
      }
      const names = identifierNames(expression);
      const found = [...names].map((name) => tainted.get(name)).filter(Boolean);
      if (!found.length) return null;
      const merged = { sources: [], validated: found.every((item) => item.validated), validationEvidence: found.every((item) => item.validated) ? found.map((item) => item.validationEvidence).filter(Boolean).join(",") : null };
      for (const item of found) for (const source of item.sources) if (!merged.sources.some((existing) => existing.line === source.line && existing.expression === source.expression)) merged.sources.push(source);
      return merged;
    };
    const cloneState = () => new Map([...tainted].map(([name, flow]) => [name, cloneFlow(flow)]));
    const restoreState = (state) => {
      tainted.clear();
      for (const [name, flow] of state) tainted.set(name, cloneFlow(flow));
    };
    const mergeStates = (states) => {
      const names = new Set(states.flatMap((state) => [...state.keys()]));
      tainted.clear();
      for (const name of names) {
        const candidates = states.map((state) => state.get(name)).filter(Boolean);
        if (!candidates.length) continue;
        const merged = {
          sources: [],
          validated: candidates.every((item) => item.validated),
          validationEvidence: null
        };
        for (const item of candidates) {
          for (const source of item.sources) {
            if (!merged.sources.some((existing) => existing.line === source.line && existing.expression === source.expression)) merged.sources.push({ ...source });
          }
        }
        if (merged.validated) merged.validationEvidence = [...new Set(candidates.map((item) => item.validationEvidence).filter(Boolean))].join(",") || null;
        tainted.set(name, merged);
      }
    };
    const walk = (node) => {
      if (!node || (node !== fn.body && isFunctionLike(node))) return;
      if (ts.isIfStatement(node)) {
        walk(node.expression);
        const before = cloneState();
        walk(node.thenStatement);
        const thenState = cloneState();
        restoreState(before);
        if (node.elseStatement) walk(node.elseStatement);
        const elseState = cloneState();
        mergeStates([thenState, elseState]);
        return;
      }
      if (ts.isConditionalExpression(node)) {
        walk(node.condition);
        const before = cloneState();
        walk(node.whenTrue);
        const trueState = cloneState();
        restoreState(before);
        walk(node.whenFalse);
        const falseState = cloneState();
        mergeStates([trueState, falseState]);
        return;
      }
      if (ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node) || ts.isWhileStatement(node)) {
        if (ts.isForStatement(node)) {
          walk(node.initializer);
          walk(node.condition);
        } else {
          walk(node.expression);
        }
        const before = cloneState();
        walk(node.statement);
        const bodyState = cloneState();
        if (ts.isForStatement(node) && node.incrementor) {
          walk(node.incrementor);
        }
        const iterationState = cloneState();
        mergeStates([before, bodyState, iterationState]);
        return;
      }
      if (ts.isDoStatement(node)) {
        walk(node.statement);
        walk(node.expression);
        return;
      }
      if (ts.isSwitchStatement(node)) {
        walk(node.expression);
        const before = cloneState();
        const states = [before];
        for (let start = 0; start < node.caseBlock.clauses.length; start++) {
          restoreState(before);
          for (let index = start; index < node.caseBlock.clauses.length; index++) {
            for (const statement of node.caseBlock.clauses[index].statements) walk(statement);
            states.push(cloneState());
          }
        }
        mergeStates(states);
        return;
      }
      if (ts.isTryStatement(node)) {
        const before = cloneState();
        walk(node.tryBlock);
        const tryState = cloneState();
        restoreState(before);
        if (node.catchClause) {
          mergeStates([before, tryState]);
          walk(node.catchClause);
        }
        const catchState = cloneState();
        mergeStates(node.catchClause ? [tryState, catchState] : [tryState, before]);
        if (node.finallyBlock) walk(node.finallyBlock);
        return;
      }
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        const value = flowFor(node.initializer);
        if (value) tainted.set(node.name.text, cloneFlow(value));
      }
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          (ts.isIdentifier(node.left) || ts.isPropertyAccessExpression(node.left) || ts.isElementAccessExpression(node.left))) {
        const key = node.left.getText(sourceFile);
        const value = flowFor(node.right);
        if (value) tainted.set(key, cloneFlow(value));
        else tainted.delete(key);
      }
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && ts.isObjectLiteralExpression(node.initializer)) {
        for (const property of node.initializer.properties) {
          if (!ts.isPropertyAssignment(property)) continue;
          const propertyName = ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name) ? property.name.text : null;
          const value = flowFor(property.initializer);
          if (propertyName && value) tainted.set(node.name.text + "." + propertyName, cloneFlow(value));
        }
      }
      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        const method = ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isIdentifier(callee) ? callee.text : "";
        const receiver = receiverText(callee);
        // Model common higher-order APIs conservatively: tainted collections/arguments
        // may be supplied to a callback's first parameter.
        const callback = node.arguments.find((argument) => ts.isArrowFunction(argument) || ts.isFunctionExpression(argument));
        if (callback && depth < 4 && callback.parameters?.length) {
          const callbackInputs = [
            ts.isPropertyAccessExpression(callee) ? flowFor(callee.expression) : null,
            ...node.arguments.filter((argument) => argument !== callback).map((argument) => flowFor(argument))
          ].filter(Boolean);
          if (callbackInputs.length) {
            const callbackFlow = { sources: [], validated: callbackInputs.every((item) => item.validated), validationEvidence: null };
            for (const item of callbackInputs) for (const source of item.sources) {
              if (!callbackFlow.sources.some((existing) => existing.file === source.file && existing.line === source.line)) callbackFlow.sources.push({ ...source });
            }
            visitFunction(callback, [callbackFlow], depth + 1, callStack);
          }
        }
        if (depth < 4 && (ts.isIdentifier(callee) || ts.isPropertyAccessExpression(callee))) {
          let targetFunction = ts.isIdentifier(callee) ? functionsByName.get(callee.text) : null;
          if (!targetFunction && options.resolveFunction) targetFunction = options.resolveFunction(node);
          const targetKey = targetFunction ? path.resolve(targetFunction.getSourceFile().fileName) + ":" + targetFunction.pos : null;
          if (targetFunction && targetKey && !callStack.has(targetKey)) {
            const propagated = (targetFunction.parameters || []).map((_, index) => node.arguments[index] ? flowFor(node.arguments[index]) : null);
            if (propagated.some(Boolean)) {
              const nextStack = new Set(callStack);
              nextStack.add(functionKey);
              if (targetFunction.getSourceFile() === sourceFile) visitFunction(targetFunction, propagated, depth + 1, nextStack);
              else if (options.analyzeFunction) flows.push(...options.analyzeFunction(targetFunction, propagated, depth + 1, nextStack));
            }
          }
        }
        const isSchemaParser = ["parse", "parseAsync"].includes(method) &&
          (/(schema|validator|zod)/i.test(receiver) || /^(schema|validator|.*Schema)$/.test(receiver));
        if (isSchemaParser && node.arguments.length) {
          const input = flowFor(node.arguments[0]);
          if (input) {
            const output = { ...cloneFlow(input), validated: true, validationEvidence: "schema_parse_return_value" };
            const parent = node.parent;
            if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) tainted.set(parent.name.text, output);
            validationFacts.push({
              file: rel, line: line(node), validator: receiver + "." + method,
              evidence: "static_schema_parse_call", confidence: "medium",
              sourceLines: input.sources.map((source) => source.line)
            });
          }
        }
        if (sinkNames.has(method)) {
          for (const argument of node.arguments) {
            const input = flowFor(argument);
            if (!input) continue;
            flows.push({
              file: rel, function: fn.name?.getText(sourceFile) || null,
              source: input.sources, sink: { name: method, line: line(node), receiver: receiver || null },
              validation: input.validated ? { status: "validated_value_reaches_sink", evidence: input.validationEvidence } : { status: "no_recognized_validation_on_tracked_value", evidence: null },
              evidence: options.crossFile ? "cross_file_interprocedural_argument_and_alias" : depth ? "same_file_interprocedural_argument_and_alias" : "intraprocedural_identifier_alias",
              confidence: "medium",
              limitations: ["direct-call propagation across resolved local functions and callback parameters is bounded to depth four; callback modeling is limited to direct inline callbacks and tainted receiver/argument values", "simple object-literal property assignments and direct property reads/writes are tracked, but general heap aliasing, nested mutation and computed-key resolution are incomplete", "if/conditional and try/catch states use conservative joins; loop bodies are analyzed once with zero-iteration joins and switch clauses with conservative fall-through, not precise iteration, abrupt-exit or exception semantics; reflection, method dispatch and runtime behavior remain unsupported"]
            });
          }
        }
      }
      ts.forEachChild(node, walk);
    };
    walk(fn.body);
  };
  const visit = (node) => {
    if (isFunctionLike(node)) visitFunction(node);
    ts.forEachChild(node, visit);
  };
  if (options.seedFunction) visitFunction(options.seedFunction, options.seedParameters || [], options.depth || 0, options.callStack || new Set());
  else visit(sourceFile);
  const uniqueFlows = [...new Map(flows.map((flow) => [
    [flow.file, flow.function, flow.sink.name, flow.sink.line, flow.source.map((source) => (source.file || flow.file) + ":" + source.line).join(",")].join("|"), flow
  ])).values()];
  return { dataFlows: uniqueFlows.slice(0, 500), validationFacts: validationFacts.slice(0, 500), truncated: flows.length > 500 || validationFacts.length > 500 };
}

export function extractFrameworkFacts(ts, sourceFile, rel) {
  const routes = [];
  const config = [];
  const dataObjects = [];
  const events = [];
  const apiClients = [];
  const integrations = [];
  const imports = new Set();
  const { dataFlows, validationFacts, truncated: dataFlowTruncated } = extractStaticDataFlows(ts, sourceFile, rel);
  const addUnique = (list, item, key) => {
    const signature = key(item);
    if (!list.some((existing) => key(existing) === signature)) list.push(item);
  };

  const visit = (node) => {
    if (ts.isImportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) imports.add(node.moduleSpecifier.text);

    if (ts.isClassDeclaration(node)) {
      const className = node.name?.text || "default";
      const decorators = decoratorsOf(ts, node);
      const controller = decorators.find((d) => decoratorName(ts, d) === "Controller");
      const entity = decorators.find((d) => decoratorName(ts, d) === "Entity");
      const processor = decorators.find((d) => ["Processor", "Queue"].includes(decoratorName(ts, d)));
      if (controller) {
        const basePath = clean(decoratorArg(ts, controller) || "");
        for (const member of node.members) {
          if (!ts.isMethodDeclaration(member)) continue;
          const methodDecorator = decoratorsOf(ts, member).find((d) => ["Get", "Post", "Put", "Patch", "Delete", "Options", "Head", "All"].includes(decoratorName(ts, d)));
          if (!methodDecorator) continue;
          const verb = decoratorName(ts, methodDecorator).toUpperCase();
          const routePath = clean(decoratorArg(ts, methodDecorator) || "");
          const fullPath = [basePath, routePath].filter(Boolean).join("/").replace(/\/+/g, "/");
          const requestTypes = member.parameters.flatMap((parameter) => {
            const decorators = decoratorsOf(ts, parameter).map((item) => decoratorName(ts, item)).filter(Boolean);
            const type = typeHint(parameter.type, sourceFile);
            return type && decorators.some((name) => ["Body", "Param", "Query", "Headers"].includes(name))
              ? [{ name: propertyName(ts, parameter.name), decorators, type }]
              : [];
          });
          addUnique(routes, fact("route", fullPath || "/", rel, lineOf(sourceFile, member), "nestjs", {
            method: verb === "ALL" ? "*" : verb,
            controller: className,
            handler: propertyName(ts, member.name),
            requestTypes,
            responseType: typeHint(member.type, sourceFile)
          }), (x) => [x.method, x.value, x.handler].join("|"));
        }
      }
      if (entity) {
        const table = clean(decoratorArg(ts, entity) || className);
        if (!SECRET_KEY.test(table)) {
          addUnique(dataObjects, fact("entity", table, rel, lineOf(sourceFile, node), "typeorm", {
            entity: className,
            columns: node.members.filter((m) => ts.isPropertyDeclaration(m)).map((m) => ({
              name: propertyName(ts, m.name),
              decorators: decoratorsOf(ts, m).map((d) => decoratorName(ts, d)).filter(Boolean)
            })).filter((c) => c.name && !SECRET_KEY.test(c.name))
          }), (x) => x.value);
        }
      }
      if (processor) {
        const queue = clean(decoratorArg(ts, processor) || className);
        addUnique(events, fact("queue", queue, rel, lineOf(sourceFile, node), "bullmq", { role: "processor", className }), (x) => [x.kind, x.value, x.file, x.line].join("|"));
      }
      for (const member of node.members) {
        if (!ts.isMethodDeclaration(member)) continue;
        for (const d of decoratorsOf(ts, member)) {
          const name = decoratorName(ts, d);
          const value = decoratorArg(ts, d);
          if (name === "OnEvent" && value && !SECRET_KEY.test(value)) {
            addUnique(events, fact("event", value, rel, lineOf(sourceFile, member), "event-emitter", { role: "handler", className, handler: propertyName(ts, member.name) }), (x) => [x.kind, x.value, x.file, x.line].join("|"));
          }
          if (name === "Process" && value && !SECRET_KEY.test(value)) {
            addUnique(events, fact("job", value, rel, lineOf(sourceFile, member), "bull", { role: "processor", className, handler: propertyName(ts, member.name) }), (x) => [x.kind, x.value, x.file, x.line].join("|"));
          }
        }
      }
    }

    if (ts.isCallExpression(node)) {
      const expression = node.expression;
      const method = ts.isPropertyAccessExpression(expression) ? expression.name.text : null;
      const receiver = ts.isPropertyAccessExpression(expression) ? expression.expression.getText(sourceFile) : null;
      const first = literal(ts, node.arguments[0]);
      const callName = ts.isIdentifier(expression) ? expression.text : method;
      const httpMethods = new Set(["get","post","put","patch","delete","options","head"]);
      const isHttpClient = method && /(axios|httpService|request|got|client)/i.test(receiver || "") && !/(router|app|server|api)/i.test(receiver || "");
      const isFetch = callName === "fetch";
      if (first && (isFetch || (isHttpClient && httpMethods.has(method.toLowerCase())))) {
        const verb = isFetch ? "GET" : method.toUpperCase();
        if (first.startsWith("http://") || first.startsWith("https://")) {
          try {
            const parsed = new URL(first);
            if (!parsed.username && !parsed.password && parsed.hostname && !["localhost","127.0.0.1","::1"].includes(parsed.hostname.toLowerCase())) {
              addUnique(integrations, fact("integration", parsed.hostname.toLowerCase(), rel, lineOf(sourceFile, node), "http-client", { method: verb, path: parsed.pathname || "/", host: parsed.hostname.toLowerCase() }), (x) => [x.host,x.method,x.path,x.file,x.line].join("|"));
            }
          } catch {}
        } else if (first.startsWith("/") || first.startsWith("./") || first.startsWith("../")) {
          const routePath = first.split("?")[0].split("#")[0];
          const typeArguments = node.typeArguments || [];
          const responseType = typeHint(typeArguments[0], sourceFile);
          const requestType = typeArguments.length >= 3 ? typeHint(typeArguments[2], sourceFile) : null;
          addUnique(apiClients, fact("api_client", routePath, rel, lineOf(sourceFile, node), "http-client", {
            method: verb, path: routePath, requestType, responseType
          }), (x) => [x.method,x.path,x.file,x.line].join("|"));
        }
      }
      if (method && first && !SECRET_KEY.test(first)) {
        if (["get", "post", "put", "patch", "delete", "options", "head", "all"].includes(method.toLowerCase()) &&
            /\b(router|app|server|api)\b/i.test(receiver || "")) {
          addUnique(routes, fact("route", clean(first), rel, lineOf(sourceFile, node), "express", {
            method: method.toUpperCase() === "ALL" ? "*" : method.toUpperCase(),
            handler: node.arguments[1]?.getText(sourceFile).slice(0, 120) || null
          }), (x) => [x.method, x.value, x.file, x.line].join("|"));
        }
        if (["get", "getOrThrow"].includes(method) && /config/i.test(receiver || "")) {
          addUnique(config, fact("config", clean(first), rel, lineOf(sourceFile, node), "config-service"), (x) => x.value);
        }
        if (["emit", "emitAsync", "publish", "send", "add", "consume", "subscribe"].includes(method)) {
          const kind = ["add"].includes(method) ? "job" : ["consume", "subscribe"].includes(method) ? "queue" : "event";
          const role = ["emit", "emitAsync", "publish", "send", "add"].includes(method) ? "producer" : "consumer";
          addUnique(events, fact(kind, clean(first), rel, lineOf(sourceFile, node), "message-api", { role, operation: method }), (x) => [x.kind, x.value, x.file, x.line, x.role].join("|"));
        }
      }
    }

    if (ts.isPropertyAccessExpression(node)) {
      const text = node.getText(sourceFile);
      let key = null;
      if (/^(process\.env|import\.meta\.env)\./.test(text)) key = node.name.text;
      if (key && !SECRET_KEY.test(key)) {
        addUnique(config, fact("config", key, rel, lineOf(sourceFile, node), text.startsWith("process") ? "node-env" : "bundler-env"), (x) => x.value);
      }
    }
    if (ts.isElementAccessExpression(node)) {
      const receiver = node.expression.getText(sourceFile);
      const key = literal(ts, node.argumentExpression);
      if (/^(process\.env|import\.meta\.env)$/.test(receiver) && key && !SECRET_KEY.test(key)) {
        addUnique(config, fact("config", key, rel, lineOf(sourceFile, node), receiver.startsWith("process") ? "node-env" : "bundler-env"), (x) => x.value);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  const frameworks = [];
  if ([...imports].some((x) => x.startsWith("@nestjs/"))) frameworks.push("nestjs");
  if ([...imports].some((x) => ["express", "koa", "fastify"].includes(x))) frameworks.push([...imports].find((x) => ["express", "koa", "fastify"].includes(x)));
  if ([...imports].some((x) => x.includes("typeorm"))) frameworks.push("typeorm");
  if ([...imports].some((x) => x.includes("bullmq") || x === "bull")) frameworks.push("bull");
  if ([...imports].some((x) => x.includes("event-emitter"))) frameworks.push("event-emitter");
  return { routes, config, dataObjects, events, apiClients, integrations, dataFlows, validationFacts, dataFlowTruncated, frameworks: [...new Set(frameworks)].sort() };
}
