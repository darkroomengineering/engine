// Zero-dependency typed schema validator and Draft 2020-12 JSON Schema emitter.
// Replaces the 8.1 MB `zod` runtime dependency while keeping strict TypeScript
// inference (`z.infer`, `z.input`) and `z.toJSONSchema` parity across Engine.

export interface ZodIssue {
  code: string;
  path: (string | number)[];
  message: string;
}

export class ZodError extends Error {
  public readonly issues: ZodIssue[];
  constructor(issues: ZodIssue[]) {
    super(
      issues.map((i) => `${i.path.length ? `${i.path.join(".")}: ` : ""}${i.message}`).join("; "),
    );
    this.name = "ZodError";
    this.issues = issues;
  }
}

export type SafeParseSuccess<T> = { success: true; data: T; error?: undefined };
export type SafeParseError = { success: false; error: ZodError; data?: undefined };
export type SafeParseResult<T> = SafeParseSuccess<T> | SafeParseError;

export interface RefinementCtx {
  addIssue(issue: { code?: string; path?: (string | number)[]; message: string }): void;
}

export type JsonSchema = Record<string, unknown>;

type ParseResult<T> = { ok: true; value: T } | { ok: false; issues: ZodIssue[] };

function fail(
  message: string,
  path: (string | number)[] = [],
  code = "custom",
): ParseResult<never> {
  return { ok: false, issues: [{ code, path, message }] };
}

function prefixIssues(issues: ZodIssue[], segment: string | number): ZodIssue[] {
  return issues.map((i) => ({ ...i, path: [segment, ...i.path] }));
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function msgOf(
  msg?: string | { message?: string; error?: string },
  fallback = "Invalid value",
): string {
  if (typeof msg === "string") return msg;
  if (msg && typeof msg === "object") return msg.message ?? msg.error ?? fallback;
  return fallback;
}

export abstract class ZodType<Output = unknown, Input = Output> {
  declare readonly _output: Output;
  declare readonly _input: Input;
  protected _description?: string;
  protected _meta?: Record<string, unknown>;

  abstract _parse(input: unknown): ParseResult<Output>;
  abstract _toJsonSchema(): JsonSchema;

  parse(input: unknown): Output {
    const res = this._parse(input);
    if (!res.ok) throw new ZodError(res.issues);
    return res.value;
  }

  safeParse(input: unknown): SafeParseResult<Output> {
    const res = this._parse(input);
    if (res.ok) return { success: true, data: res.value };
    return { success: false, error: new ZodError(res.issues) };
  }

  optional(): ZodOptional<this> {
    return new ZodOptional(this);
  }

  nullable(): ZodNullable<this> {
    return new ZodNullable(this);
  }

  nullish(): ZodOptional<ZodNullable<this>> {
    return new ZodOptional(new ZodNullable(this));
  }

  default(value: Output | (() => Output)): ZodDefault<this> {
    return new ZodDefault(this, value);
  }

  catch(value: Output | (() => Output)): ZodCatch<this> {
    return new ZodCatch(this, value);
  }

  describe(description: string): this {
    const copy = Object.assign(Object.create(Object.getPrototypeOf(this)), this) as this;
    copy._description = description;
    return copy;
  }

  meta(data: Record<string, unknown>): this {
    const copy = Object.assign(Object.create(Object.getPrototypeOf(this)), this) as this;
    copy._meta = { ...this._meta, ...data };
    return copy;
  }

  brand<B extends string | symbol>(): ZodType<Output & { readonly __brand: B }, Input> {
    return this as unknown as ZodType<Output & { readonly __brand: B }, Input>;
  }

  refine(
    check: (val: Output) => unknown,
    opts?: string | { message?: string; path?: (string | number)[] },
  ): ZodEffects<Output, Input> {
    const message = typeof opts === "string" ? opts : (opts?.message ?? "Invalid input");
    const extraPath = typeof opts === "object" && opts?.path ? opts.path : [];
    return new ZodEffects(this, (val) => {
      if (check(val)) return { ok: true, value: val };
      return fail(message, extraPath, "custom");
    });
  }

  superRefine(check: (val: Output, ctx: RefinementCtx) => void): ZodEffects<Output, Input> {
    return new ZodEffects(this, (val) => {
      const issues: ZodIssue[] = [];
      check(val, {
        addIssue(issue) {
          issues.push({
            code: issue.code ?? "custom",
            path: issue.path ?? [],
            message: issue.message,
          });
        },
      });
      return issues.length === 0 ? { ok: true, value: val } : { ok: false, issues };
    });
  }

  transform<Next>(fn: (val: Output) => Next): ZodEffects<Next, Input> {
    return new ZodEffects(this, (val) => ({ ok: true, value: fn(val) }));
  }

  pipe<Target extends ZodType<unknown, unknown>>(target: Target): ZodPipe<this, Target> {
    return new ZodPipe(this, target);
  }

  or<Other extends ZodType<unknown, unknown>>(other: Other): ZodUnion<readonly [this, Other]> {
    return new ZodUnion([this, other] as const);
  }

  protected decorateSchema(base: JsonSchema): JsonSchema {
    const out: JsonSchema = { ...base };
    if (this._description !== undefined) out.description = this._description;
    if (this._meta) Object.assign(out, this._meta);
    return out;
  }
}

class ZodEffects<Output, Input> extends ZodType<Output, Input> {
  readonly isOptional: boolean;
  constructor(
    private readonly inner: ZodType<unknown, Input>,
    private readonly effect: (val: never) => ParseResult<Output>,
  ) {
    super();
    this.isOptional = isSchemaOptional(inner);
  }

  _parse(input: unknown): ParseResult<Output> {
    const base = this.inner._parse(input);
    if (!base.ok) return base;
    return this.effect(base.value as never);
  }

  _toJsonSchema(): JsonSchema {
    return this.decorateSchema(this.inner._toJsonSchema());
  }
}

class ZodPipe<
  A extends ZodType<unknown, unknown>,
  B extends ZodType<unknown, unknown>,
> extends ZodType<B["_output"], A["_input"]> {
  constructor(
    private readonly first: A,
    private readonly second: B,
  ) {
    super();
  }

  _parse(input: unknown): ParseResult<B["_output"]> {
    const r1 = this.first._parse(input);
    if (!r1.ok) return r1;
    return this.second._parse(r1.value) as ParseResult<B["_output"]>;
  }

  _toJsonSchema(): JsonSchema {
    return this.decorateSchema(this.second._toJsonSchema());
  }
}

class ZodPreprocess<T extends ZodType<unknown, unknown>> extends ZodType<T["_output"], unknown> {
  constructor(
    private readonly preprocessFn: (val: unknown) => unknown,
    private readonly target: T,
  ) {
    super();
  }

  _parse(input: unknown): ParseResult<T["_output"]> {
    return this.target._parse(this.preprocessFn(input)) as ParseResult<T["_output"]>;
  }

  _toJsonSchema(): JsonSchema {
    return this.decorateSchema(this.target._toJsonSchema());
  }
}

export class ZodOptional<T extends ZodType<unknown, unknown>> extends ZodType<
  T["_output"] | undefined,
  T["_input"] | undefined
> {
  readonly isOptional = true;
  constructor(public readonly inner: T) {
    super();
  }

  unwrap(): T {
    return this.inner;
  }

  _parse(input: unknown): ParseResult<T["_output"] | undefined> {
    if (input === undefined) return { ok: true, value: undefined };
    return this.inner._parse(input) as ParseResult<T["_output"] | undefined>;
  }

  _toJsonSchema(): JsonSchema {
    return this.decorateSchema(this.inner._toJsonSchema());
  }
}

export class ZodNullable<T extends ZodType<unknown, unknown>> extends ZodType<
  T["_output"] | null,
  T["_input"] | null
> {
  constructor(public readonly inner: T) {
    super();
  }

  unwrap(): T {
    return this.inner;
  }

  _parse(input: unknown): ParseResult<T["_output"] | null> {
    if (input === null) return { ok: true, value: null };
    return this.inner._parse(input) as ParseResult<T["_output"] | null>;
  }

  _toJsonSchema(): JsonSchema {
    return this.decorateSchema({ anyOf: [this.inner._toJsonSchema(), { type: "null" }] });
  }
}

export class ZodDefault<T extends ZodType<unknown, unknown>> extends ZodType<
  T["_output"],
  T["_input"] | undefined
> {
  readonly isOptional = true;
  constructor(
    public readonly inner: T,
    private readonly defaultVal: T["_output"] | (() => T["_output"]),
  ) {
    super();
  }

  _parse(input: unknown): ParseResult<T["_output"]> {
    if (input === undefined) {
      const val =
        typeof this.defaultVal === "function"
          ? (this.defaultVal as () => T["_output"])()
          : structuredClone(this.defaultVal);
      return { ok: true, value: val };
    }
    return this.inner._parse(input) as ParseResult<T["_output"]>;
  }

  _toJsonSchema(): JsonSchema {
    const base = this.inner._toJsonSchema();
    const def =
      typeof this.defaultVal === "function"
        ? (this.defaultVal as () => T["_output"])()
        : this.defaultVal;
    return this.decorateSchema({ ...base, default: def });
  }
}

class ZodCatch<T extends ZodType<unknown, unknown>> extends ZodType<T["_output"], unknown> {
  constructor(
    private readonly inner: T,
    private readonly fallback: T["_output"] | (() => T["_output"]),
  ) {
    super();
  }

  _parse(input: unknown): ParseResult<T["_output"]> {
    const res = this.inner._parse(input);
    if (res.ok) return res as ParseResult<T["_output"]>;
    const val =
      typeof this.fallback === "function" ? (this.fallback as () => T["_output"])() : this.fallback;
    return { ok: true, value: val };
  }

  _toJsonSchema(): JsonSchema {
    return this.decorateSchema(this.inner._toJsonSchema());
  }
}

interface StringCheck {
  test: (s: string) => boolean;
  message: string;
  schema?: JsonSchema;
}

export class ZodString extends ZodType<string> {
  private readonly checks: StringCheck[];
  private readonly shouldTrim: boolean;

  constructor(checks: StringCheck[] = [], shouldTrim = false) {
    super();
    this.checks = checks;
    this.shouldTrim = shouldTrim;
  }

  private withCheck(check: StringCheck): ZodString {
    const next = new ZodString([...this.checks, check], this.shouldTrim);
    next._description = this._description;
    next._meta = this._meta;
    return next;
  }

  trim(): ZodString {
    const next = new ZodString([...this.checks], true);
    next._description = this._description;
    next._meta = this._meta;
    return next;
  }

  min(n: number, msg?: string | { message?: string; error?: string }): ZodString {
    return this.withCheck({
      test: (s) => s.length >= n,
      message: msgOf(msg, `String must contain at least ${n} character(s)`),
      schema: { minLength: n },
    });
  }

  max(n: number, msg?: string | { message?: string; error?: string }): ZodString {
    return this.withCheck({
      test: (s) => s.length <= n,
      message: msgOf(msg, `String must contain at most ${n} character(s)`),
      schema: { maxLength: n },
    });
  }

  length(n: number, msg?: string | { message?: string; error?: string }): ZodString {
    return this.withCheck({
      test: (s) => s.length === n,
      message: msgOf(msg, `String must contain exactly ${n} character(s)`),
      schema: { minLength: n, maxLength: n },
    });
  }

  regex(re: RegExp, msg?: string | { message?: string; error?: string }): ZodString {
    return this.withCheck({
      test: (s) => re.test(s),
      message: msgOf(msg, "Invalid string"),
      schema: { pattern: re.source },
    });
  }

  startsWith(prefix: string, msg?: string | { message?: string; error?: string }): ZodString {
    return this.withCheck({
      test: (s) => s.startsWith(prefix),
      message: msgOf(msg, `String must start with "${prefix}"`),
    });
  }

  endsWith(suffix: string, msg?: string | { message?: string; error?: string }): ZodString {
    return this.withCheck({
      test: (s) => s.endsWith(suffix),
      message: msgOf(msg, `String must end with "${suffix}"`),
    });
  }

  includes(substr: string, msg?: string | { message?: string; error?: string }): ZodString {
    return this.withCheck({
      test: (s) => s.includes(substr),
      message: msgOf(msg, `String must include "${substr}"`),
    });
  }

  _parse(input: unknown): ParseResult<string> {
    if (typeof input !== "string") return fail("Expected string", [], "invalid_type");
    const val = this.shouldTrim ? input.trim() : input;
    for (const check of this.checks) {
      if (!check.test(val)) return fail(check.message, [], "invalid_string");
    }
    return { ok: true, value: val };
  }

  _toJsonSchema(): JsonSchema {
    const out: JsonSchema = { type: "string" };
    for (const check of this.checks) {
      if (check.schema) Object.assign(out, check.schema);
    }
    return this.decorateSchema(out);
  }
}

interface NumberCheck {
  test: (n: number) => boolean;
  message: string;
  schema?: JsonSchema;
  isInt?: boolean;
}

export class ZodNumber extends ZodType<number> {
  private readonly checks: NumberCheck[];

  constructor(checks: NumberCheck[] = []) {
    super();
    this.checks = checks;
  }

  private withCheck(check: NumberCheck): ZodNumber {
    const next = new ZodNumber([...this.checks, check]);
    next._description = this._description;
    next._meta = this._meta;
    return next;
  }

  int(msg?: string | { message?: string; error?: string }): ZodNumber {
    return this.withCheck({
      test: (n) => Number.isSafeInteger(n),
      message: msgOf(msg, "Expected safe integer"),
      isInt: true,
    });
  }

  finite(msg?: string | { message?: string; error?: string }): ZodNumber {
    return this.withCheck({
      test: (n) => Number.isFinite(n),
      message: msgOf(msg, "Expected finite number"),
    });
  }

  min(n: number, msg?: string | { message?: string; error?: string }): ZodNumber {
    return this.withCheck({
      test: (v) => v >= n,
      message: msgOf(msg, `Number must be greater than or equal to ${n}`),
      schema: { minimum: n },
    });
  }

  max(n: number, msg?: string | { message?: string; error?: string }): ZodNumber {
    return this.withCheck({
      test: (v) => v <= n,
      message: msgOf(msg, `Number must be less than or equal to ${n}`),
      schema: { maximum: n },
    });
  }

  positive(msg?: string | { message?: string; error?: string }): ZodNumber {
    return this.withCheck({
      test: (v) => v > 0,
      message: msgOf(msg, "Number must be positive"),
      schema: { exclusiveMinimum: 0 },
    });
  }

  nonnegative(msg?: string | { message?: string; error?: string }): ZodNumber {
    return this.withCheck({
      test: (v) => v >= 0,
      message: msgOf(msg, "Number must be greater than or equal to 0"),
      schema: { minimum: 0 },
    });
  }

  _parse(input: unknown): ParseResult<number> {
    if (typeof input !== "number" || !Number.isFinite(input)) {
      return fail("Expected finite number", [], "invalid_type");
    }
    for (const check of this.checks) {
      if (!check.test(input)) return fail(check.message, [], "too_small");
    }
    return { ok: true, value: input };
  }

  _toJsonSchema(): JsonSchema {
    const isInt = this.checks.some((c) => c.isInt);
    const out: JsonSchema = { type: isInt ? "integer" : "number" };
    for (const check of this.checks) {
      if (check.schema) Object.assign(out, check.schema);
    }
    return this.decorateSchema(out);
  }
}

class ZodBoolean extends ZodType<boolean> {
  _parse(input: unknown): ParseResult<boolean> {
    if (typeof input !== "boolean") return fail("Expected boolean", [], "invalid_type");
    return { ok: true, value: input };
  }
  _toJsonSchema(): JsonSchema {
    return this.decorateSchema({ type: "boolean" });
  }
}

class ZodNull extends ZodType<null> {
  _parse(input: unknown): ParseResult<null> {
    if (input !== null) return fail("Expected null", [], "invalid_type");
    return { ok: true, value: null };
  }
  _toJsonSchema(): JsonSchema {
    return this.decorateSchema({ type: "null" });
  }
}

class ZodUnknown extends ZodType<unknown> {
  _parse(input: unknown): ParseResult<unknown> {
    return { ok: true, value: input };
  }
  _toJsonSchema(): JsonSchema {
    return this.decorateSchema({});
  }
}

export type JsonValue =
  string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

function isJsonValue(v: unknown): v is JsonValue {
  if (v === null) return true;
  if (typeof v === "string" || typeof v === "boolean") return true;
  if (typeof v === "number") return Number.isFinite(v);
  if (Array.isArray(v)) return v.every(isJsonValue);
  if (isPlainObject(v)) return Object.values(v).every(isJsonValue);
  return false;
}

class ZodJson extends ZodType<JsonValue> {
  _parse(input: unknown): ParseResult<JsonValue> {
    if (!isJsonValue(input)) return fail("Expected JSON value", [], "invalid_type");
    return { ok: true, value: input };
  }
  _toJsonSchema(): JsonSchema {
    return this.decorateSchema({});
  }
}

type PrimitiveLiteral = string | number | boolean | null;

class ZodLiteral<T extends PrimitiveLiteral> extends ZodType<T> {
  public readonly values: readonly T[];
  public readonly value: T;
  constructor(value: T | readonly T[]) {
    super();
    this.values = Array.isArray(value) ? (value as readonly T[]) : [value as T];
    this.value = this.values[0] as T;
  }
  _parse(input: unknown): ParseResult<T> {
    if (!this.values.includes(input as T)) {
      return fail(
        `Expected literal ${JSON.stringify(this.values.length === 1 ? this.value : this.values)}`,
        [],
        "invalid_literal",
      );
    }
    return { ok: true, value: input as T };
  }
  _toJsonSchema(): JsonSchema {
    return this.decorateSchema(
      this.values.length === 1 ? { const: this.value } : { enum: [...this.values] },
    );
  }
}

export class ZodEnum<const T extends readonly string[]> extends ZodType<T[number]> {
  public readonly options: T;
  private readonly set: Set<string>;
  constructor(values: T) {
    super();
    this.options = values;
    this.set = new Set(values);
  }
  _parse(input: unknown): ParseResult<T[number]> {
    if (typeof input !== "string" || !this.set.has(input)) {
      return fail(`Expected one of: ${this.options.join(", ")}`, [], "invalid_enum_value");
    }
    return { ok: true, value: input as T[number] };
  }
  _toJsonSchema(): JsonSchema {
    return this.decorateSchema({ type: "string", enum: [...this.options] });
  }
}

export class ZodArray<T extends ZodType<unknown, unknown>> extends ZodType<
  T["_output"][],
  T["_input"][]
> {
  private readonly minLen?: number;
  private readonly maxLen?: number;

  constructor(
    public readonly element: T,
    minLen?: number,
    maxLen?: number,
  ) {
    super();
    this.minLen = minLen;
    this.maxLen = maxLen;
  }

  min(n: number): ZodArray<T> {
    const next = new ZodArray(this.element, n, this.maxLen);
    next._description = this._description;
    next._meta = this._meta;
    return next;
  }

  max(n: number): ZodArray<T> {
    const next = new ZodArray(this.element, this.minLen, n);
    next._description = this._description;
    next._meta = this._meta;
    return next;
  }

  length(n: number): ZodArray<T> {
    const next = new ZodArray(this.element, n, n);
    next._description = this._description;
    next._meta = this._meta;
    return next;
  }

  _parse(input: unknown): ParseResult<T["_output"][]> {
    if (!Array.isArray(input)) return fail("Expected array", [], "invalid_type");
    if (this.minLen !== undefined && input.length < this.minLen) {
      return fail(`Array must contain at least ${this.minLen} element(s)`, [], "too_small");
    }
    if (this.maxLen !== undefined && input.length > this.maxLen) {
      return fail(`Array must contain at most ${this.maxLen} element(s)`, [], "too_big");
    }
    const out: T["_output"][] = [];
    const issues: ZodIssue[] = [];
    for (let i = 0; i < input.length; i++) {
      const res = this.element._parse(input[i]);
      if (res.ok) out.push(res.value);
      else issues.push(...prefixIssues(res.issues, i));
    }
    return issues.length === 0 ? { ok: true, value: out } : { ok: false, issues };
  }

  _toJsonSchema(): JsonSchema {
    const out: JsonSchema = { type: "array", items: this.element._toJsonSchema() };
    if (this.minLen !== undefined) out.minItems = this.minLen;
    if (this.maxLen !== undefined) out.maxItems = this.maxLen;
    return this.decorateSchema(out);
  }
}

export type ZodRawShape = Record<string, ZodType<unknown, unknown>>;

type OptionalOutputKeys<S extends ZodRawShape> = {
  [K in keyof S]: undefined extends S[K]["_output"] ? K : never;
}[keyof S];

type RequiredOutputKeys<S extends ZodRawShape> = Exclude<keyof S, OptionalOutputKeys<S>>;

type OptionalInputKeys<S extends ZodRawShape> = {
  [K in keyof S]: undefined extends S[K]["_input"] ? K : never;
}[keyof S];

type RequiredInputKeys<S extends ZodRawShape> = Exclude<keyof S, OptionalInputKeys<S>>;

type Flatten<T> = { [K in keyof T]: T[K] } & {};

type ObjectOutput<S extends ZodRawShape, Loose extends boolean> = Loose extends true
  ? Flatten<
      { [K in RequiredOutputKeys<S>]: S[K]["_output"] } & {
        [K in OptionalOutputKeys<S>]?: S[K]["_output"];
      }
    > & { [key: string]: unknown }
  : Flatten<
      { [K in RequiredOutputKeys<S>]: S[K]["_output"] } & {
        [K in OptionalOutputKeys<S>]?: S[K]["_output"];
      }
    >;

type ObjectInput<S extends ZodRawShape, Loose extends boolean> = Loose extends true
  ? Flatten<
      { [K in RequiredInputKeys<S>]: S[K]["_input"] } & {
        [K in OptionalInputKeys<S>]?: S[K]["_input"];
      }
    > & { [key: string]: unknown }
  : Flatten<
      { [K in RequiredInputKeys<S>]: S[K]["_input"] } & {
        [K in OptionalInputKeys<S>]?: S[K]["_input"];
      }
    >;

type ObjectMode = "strip" | "strict" | "passthrough";

function isSchemaOptional(s: ZodType<unknown, unknown>): boolean {
  return (s as { isOptional?: boolean }).isOptional === true;
}

export class ZodObject<S extends ZodRawShape, Loose extends boolean = false> extends ZodType<
  ObjectOutput<S, Loose>,
  ObjectInput<S, Loose>
> {
  public readonly shape: S;
  private readonly mode: ObjectMode;

  constructor(shape: S, mode: ObjectMode = "strip") {
    super();
    this.shape = shape;
    this.mode = mode;
  }

  strict(): ZodObject<S, false> {
    const next = new ZodObject<S, false>(this.shape, "strict");
    next._description = this._description;
    next._meta = this._meta;
    return next;
  }

  passthrough(): ZodObject<S, true> {
    const next = new ZodObject<S, true>(this.shape, "passthrough");
    next._description = this._description;
    next._meta = this._meta;
    return next;
  }

  extend<E extends ZodRawShape>(extra: E): ZodObject<Omit<S, keyof E> & E, Loose> {
    return new ZodObject<Omit<S, keyof E> & E, Loose>(
      { ...this.shape, ...extra } as Omit<S, keyof E> & E,
      this.mode,
    );
  }

  omit<K extends keyof S>(mask: Partial<Record<K, true>>): ZodObject<Omit<S, K>, Loose> {
    const next: Record<string, ZodType<unknown, unknown>> = {};
    for (const [k, v] of Object.entries(this.shape)) {
      if (!(k in mask)) next[k] = v;
    }
    return new ZodObject<Omit<S, K>, Loose>(next as Omit<S, K>, this.mode);
  }

  pick<K extends keyof S>(mask: Partial<Record<K, true>>): ZodObject<Pick<S, K>, Loose> {
    const next: Record<string, ZodType<unknown, unknown>> = {};
    for (const [k, v] of Object.entries(this.shape)) {
      if (k in mask) next[k] = v;
    }
    return new ZodObject<Pick<S, K>, Loose>(next as Pick<S, K>, this.mode);
  }

  partial(): ZodObject<{ [K in keyof S]: ZodOptional<S[K]> }, Loose> {
    const next: Record<string, ZodType<unknown, unknown>> = {};
    for (const [k, v] of Object.entries(this.shape)) {
      next[k] = v.optional();
    }
    return new ZodObject(next as { [K in keyof S]: ZodOptional<S[K]> }, this.mode);
  }

  required(): ZodObject<
    { [K in keyof S]: S[K] extends ZodOptional<infer Inner> ? Inner : S[K] },
    Loose
  > {
    const next: Record<string, ZodType<unknown, unknown>> = {};
    for (const [k, v] of Object.entries(this.shape)) {
      next[k] = v instanceof ZodOptional ? v.inner : v;
    }
    return new ZodObject(
      next as { [K in keyof S]: S[K] extends ZodOptional<infer Inner> ? Inner : S[K] },
      this.mode,
    );
  }

  _parse(input: unknown): ParseResult<ObjectOutput<S, Loose>> {
    if (!isPlainObject(input)) return fail("Expected object", [], "invalid_type");
    const out: Record<string, unknown> = {};
    const issues: ZodIssue[] = [];
    const known = new Set(Object.keys(this.shape));

    for (const [key, schema] of Object.entries(this.shape)) {
      const hasKey = Object.hasOwn(input, key);
      const rawVal = hasKey ? input[key] : undefined;
      const res = schema._parse(rawVal);
      if (res.ok) {
        if (res.value !== undefined || hasKey) out[key] = res.value;
      } else {
        issues.push(...prefixIssues(res.issues, key));
      }
    }

    for (const [key, val] of Object.entries(input)) {
      if (known.has(key)) continue;
      if (this.mode === "strict") {
        issues.push({
          code: "unrecognized_keys",
          path: [key],
          message: `Unrecognized key: "${key}"`,
        });
      } else if (this.mode === "passthrough") {
        Object.defineProperty(out, key, {
          value: val,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }

    return issues.length === 0
      ? { ok: true, value: out as ObjectOutput<S, Loose> }
      : { ok: false, issues };
  }

  _toJsonSchema(): JsonSchema {
    const properties: Record<string, JsonSchema> = {};
    const required: string[] = [];
    for (const [key, schema] of Object.entries(this.shape)) {
      properties[key] = schema._toJsonSchema();
      if (!isSchemaOptional(schema)) required.push(key);
    }
    const out: JsonSchema = { type: "object", properties };
    if (required.length > 0) out.required = required;
    if (this.mode === "passthrough") out.additionalProperties = {};
    else out.additionalProperties = false;
    return this.decorateSchema(out);
  }
}

class ZodRecord<
  K extends ZodType<string, unknown>,
  V extends ZodType<unknown, unknown>,
> extends ZodType<Record<K["_output"], V["_output"]>, Record<string, V["_input"]>> {
  constructor(
    private readonly keySchema: K,
    private readonly valueSchema: V,
  ) {
    super();
  }

  _parse(input: unknown): ParseResult<Record<K["_output"], V["_output"]>> {
    if (!isPlainObject(input)) return fail("Expected object", [], "invalid_type");
    const out: Record<string, unknown> = {};
    const issues: ZodIssue[] = [];
    for (const [k, v] of Object.entries(input)) {
      const kr = this.keySchema._parse(k);
      if (!kr.ok) {
        issues.push(...prefixIssues(kr.issues, k));
        continue;
      }
      const vr = this.valueSchema._parse(v);
      if (vr.ok) {
        Object.defineProperty(out, kr.value, {
          value: vr.value,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      } else issues.push(...prefixIssues(vr.issues, k));
    }
    return issues.length === 0
      ? { ok: true, value: out as Record<K["_output"], V["_output"]> }
      : { ok: false, issues };
  }

  _toJsonSchema(): JsonSchema {
    return this.decorateSchema({
      type: "object",
      propertyNames: this.keySchema._toJsonSchema(),
      additionalProperties: this.valueSchema._toJsonSchema(),
    });
  }
}

class ZodUnion<
  const T extends readonly [ZodType<unknown, unknown>, ...ZodType<unknown, unknown>[]],
> extends ZodType<T[number]["_output"], T[number]["_input"]> {
  constructor(public readonly options: T) {
    super();
  }

  _parse(input: unknown): ParseResult<T[number]["_output"]> {
    const allIssues: ZodIssue[] = [];
    for (const opt of this.options) {
      const res = opt._parse(input);
      if (res.ok) return res as ParseResult<T[number]["_output"]>;
      allIssues.push(...res.issues);
    }
    return {
      ok: false,
      issues: allIssues.length
        ? [allIssues[0] as ZodIssue]
        : [{ code: "invalid_union", path: [], message: "Invalid input" }],
    };
  }

  _toJsonSchema(): JsonSchema {
    return this.decorateSchema({ anyOf: this.options.map((o) => o._toJsonSchema()) });
  }
}

class ZodDiscriminatedUnion<
  const T extends readonly [ZodObject<ZodRawShape, boolean>, ...ZodObject<ZodRawShape, boolean>[]],
> extends ZodType<T[number]["_output"], T[number]["_input"]> {
  private readonly map: Map<unknown, ZodObject<ZodRawShape, boolean>>;

  constructor(
    public readonly discriminator: string,
    public readonly options: T,
  ) {
    super();
    this.map = new Map();
    for (const opt of options) {
      const field = opt.shape[discriminator];
      if (field instanceof ZodLiteral) {
        this.map.set(field.value, opt);
      } else if (field instanceof ZodEnum) {
        for (const v of field.options) this.map.set(v, opt);
      }
    }
  }

  _parse(input: unknown): ParseResult<T[number]["_output"]> {
    if (!isPlainObject(input)) return fail("Expected object", [], "invalid_type");
    const disc = input[this.discriminator];
    const branch = this.map.get(disc);
    if (!branch) {
      return fail(
        `Invalid discriminator value for "${this.discriminator}"`,
        [this.discriminator],
        "invalid_union_discriminator",
      );
    }
    return branch._parse(input) as ParseResult<T[number]["_output"]>;
  }

  _toJsonSchema(): JsonSchema {
    return this.decorateSchema({ anyOf: this.options.map((o) => o._toJsonSchema()) });
  }
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_DATETIME_Z_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const ISO_DATETIME_OFFSET_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isValidIsoDate(s: string): boolean {
  if (!ISO_DATE_RE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function isValidIsoDatetime(s: string, offset: boolean): boolean {
  const re = offset ? ISO_DATETIME_OFFSET_RE : ISO_DATETIME_Z_RE;
  if (!re.test(s)) return false;
  const datePart = s.slice(0, 10);
  if (!isValidIsoDate(datePart)) return false;
  const hour = Number(s.slice(11, 13));
  const minute = Number(s.slice(14, 16));
  const second = Number(s.slice(17, 19));
  if (hour > 23 || minute > 59 || second > 59) return false;
  if (offset && !s.endsWith("Z")) {
    const tz = s.slice(-5);
    const tzH = Number(tz.slice(0, 2));
    const tzM = Number(tz.slice(3, 5));
    if (tzH > 23 || tzM > 59) return false;
  }
  return !Number.isNaN(Date.parse(s));
}

function isValidUrl(s: string): boolean {
  try {
    new URL(s);
    return true;
  } catch {
    return false;
  }
}

export function toJSONSchema(
  schema: ZodType<unknown, unknown>,
  _opts?: { target?: string; unrepresentable?: string },
): JsonSchema {
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    ...schema._toJsonSchema(),
  };
}

export const z = {
  ZodError,
  ZodType,
  string: () => new ZodString(),
  number: () => new ZodNumber(),
  int: () => new ZodNumber().int(),
  boolean: () => new ZodBoolean(),
  null: () => new ZodNull(),
  unknown: () => new ZodUnknown(),
  json: () => new ZodJson(),
  literal: <const T extends PrimitiveLiteral>(value: T | readonly T[]) => new ZodLiteral<T>(value),
  enum: <const T extends readonly string[]>(values: T) => new ZodEnum(values),
  array: <T extends ZodType<unknown, unknown>>(element: T) => new ZodArray(element),
  object: <S extends ZodRawShape>(shape: S) => new ZodObject<S, false>(shape, "strip"),
  strictObject: <S extends ZodRawShape>(shape: S) => new ZodObject<S, false>(shape, "strict"),
  looseObject: <S extends ZodRawShape>(shape: S) => new ZodObject<S, true>(shape, "passthrough"),
  record: <K extends ZodType<string, unknown>, V extends ZodType<unknown, unknown>>(
    key: K,
    value: V,
  ) => new ZodRecord(key, value),
  partialRecord: <K extends ZodType<string, unknown>, V extends ZodType<unknown, unknown>>(
    key: K,
    value: V,
  ) =>
    new ZodRecord(key, value) as unknown as ZodType<
      Partial<Record<K["_output"], V["_output"]>>,
      Partial<Record<string, V["_input"]>>
    >,
  union: <const T extends readonly [ZodType<unknown, unknown>, ...ZodType<unknown, unknown>[]]>(
    options: T,
  ) => new ZodUnion(options),
  discriminatedUnion: <
    const T extends readonly [
      ZodObject<ZodRawShape, boolean>,
      ...ZodObject<ZodRawShape, boolean>[],
    ],
  >(
    discriminator: string,
    options: T,
  ) => new ZodDiscriminatedUnion(discriminator, options),
  preprocess: <T extends ZodType<unknown, unknown>>(fn: (val: unknown) => unknown, schema: T) =>
    new ZodPreprocess(fn, schema),
  url: () =>
    new ZodString([{ test: isValidUrl, message: "Invalid URL", schema: { format: "uri" } }]),
  uuid: () =>
    new ZodString([
      {
        test: (s) => UUID_RE.test(s),
        message: "Invalid UUID",
        schema: { format: "uuid" },
      },
    ]),
  iso: {
    date: () =>
      new ZodString([
        {
          test: isValidIsoDate,
          message: "Invalid ISO date",
          schema: { format: "date" },
        },
      ]),
    datetime: (opts?: { offset?: boolean }) =>
      new ZodString([
        {
          test: (s) => isValidIsoDatetime(s, opts?.offset === true),
          message: "Invalid ISO datetime",
          schema: { format: "date-time" },
        },
      ]),
  },
  toJSONSchema,
};

// eslint-disable-next-line extra/no-redeclare -- TypeScript value+type namespace merge for z.infer<T>
export namespace z {
  export type infer<T extends ZodType<unknown, unknown>> = T["_output"];
  export type input<T extends ZodType<unknown, unknown>> = T["_input"];
  export type ZodType<Output = unknown, Input = unknown> = import("./schema.ts").ZodType<
    Output,
    Input
  >;
  export type ZodError = import("./schema.ts").ZodError;
}
