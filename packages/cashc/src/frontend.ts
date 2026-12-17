/*
 * Front-end entry point for tools that analyse contracts without compiling them (such as @cashscript/analysis). It returns
 * the checked AST that compilation itself uses, and exports the AST node classes and operator enums needed to
 * walk it. Import it as `cashc/dist/frontend.js`. It is kept out of the main entry because the AST is an internal
 * data structure: it carries no stability guarantee and may change in any release.
 */
export { parseAndCheckFile, parseAndCheckString, type CheckedSource } from './compiler.js';
export type { CompileOptions, CompileStringOptions } from './compiler.js';
export * from './ast/AST.js';
export { BinaryOperator, NullaryOperator, UnaryOperator } from './ast/Operator.js';
export { Class, GlobalFunction, Modifier, TimeOp } from './ast/Globals.js';
export { Symbol, SymbolTable, SymbolType } from './ast/SymbolTable.js';
export { default as AstTraversal } from './ast/AstTraversal.js';
export { Location, Point } from './ast/Location.js';
