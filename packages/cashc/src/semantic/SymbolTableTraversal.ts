import { BytesType, PrimitiveType, StructFieldLayout, StructType, Type } from '@cashscript/utils';
import { GLOBAL_SYMBOL_TABLE, Modifier } from '../ast/Globals.js';
import {
  SourceFileNode,
  ContractNode,
  ParameterNode,
  VariableDefinitionNode,
  FunctionDefinitionNode,
  ConstantDefinitionNode,
  StructDefinitionNode,
  StructFieldNode,
  StructDestructuringNode,
  StructLiteralNode,
  FunctionKind,
  IdentifierNode,
  StatementNode,
  BlockNode,
  Node,
  FunctionCallNode,
  InstantiationNode,
  AssignNode,
  TupleAssignmentNode,
  ConsoleStatementNode,
  ConsoleParameterNode,
  ForNode,
  SliceNode,
  TupleAssignmentTarget,
} from '../ast/AST.js';
import AstTraversal from '../ast/AstTraversal.js';
import { SymbolTable, Symbol, SymbolType, ReferenceKind } from '../ast/SymbolTable.js';
import { Location } from '../ast/Location.js';
import { createConstantLiteral } from './LowerGlobalConstantsTraversal.js';
import {
  RedefinitionError,
  UndefinedReferenceError,
  InvalidSymbolTypeError,
  ConstantModificationError,
  DuplicateTupleTargetError,
  InvalidModifierError,
  InvalidStructDefinitionError,
  InvalidStructOperationError,
} from '../Errors.js';

export default class SymbolTableTraversal extends AstTraversal {
  private symbolTables: SymbolTable[] = [GLOBAL_SYMBOL_TABLE];
  private contractFunctionNames: Map<string, boolean> = new Map<string, boolean>();
  private currentFunction: FunctionDefinitionNode;
  private currentStructRefOwner?: ContractNode | FunctionDefinitionNode;
  private expectedSymbolType: SymbolType = SymbolType.VARIABLE;
  private insideConsoleStatement: boolean = false;

  visitSourceFile(node: SourceFileNode): Node {
    const globalFunctionTable = new SymbolTable(this.symbolTables[0]);
    node.symbolTable = globalFunctionTable;
    this.symbolTables.unshift(globalFunctionTable);

    const structNodesByName = new Map<string, StructDefinitionNode>();
    node.structs.forEach((structNode) => {
      if (parseFixedIntSpec(structNode.name) !== undefined) {
        throw new InvalidStructDefinitionError(
          structNode,
          `Struct name '${structNode.name}' is reserved for fixed-width integer struct fields`,
        );
      }
      if (globalFunctionTable.get(structNode.name) || structNodesByName.has(structNode.name)) {
        throw new RedefinitionError(structNode, structNode.name);
      }
      structNodesByName.set(structNode.name, structNode);
    });

    const resolvedStructs = new Map<string, StructType>();
    const visitingStructs = new Set<string>();
    const visitingStack: string[] = [];

    const resolveStruct = (structNode: StructDefinitionNode): StructType => {
      const existing = resolvedStructs.get(structNode.name);
      if (existing) return existing;

      visitingStructs.add(structNode.name);
      visitingStack.push(structNode.name);

      const structType = buildStructType(structNode, (field, targetName) => {
        const targetNode = structNodesByName.get(targetName);
        if (!targetNode) {
          throw new InvalidStructDefinitionError(
            field,
            `Unsupported field type '${targetName}' for field '${field.name}' in struct '${structNode.name}'; ` +
              'structs only support fixed-size byte types (byte, bytesN, pubkey, sig, datasig), fixed-width integers (int8..int64, uint8..uint64), nested structs, or a trailing bytes field',
          );
        }

        if (visitingStructs.has(targetName)) {
          const cycleStart = visitingStack.indexOf(targetName);
          const cycle = [...visitingStack.slice(cycleStart), targetName].join(' -> ');
          throw new InvalidStructDefinitionError(field, `Circular struct definition detected: ${cycle}`);
        }

        return resolveStruct(targetNode);
      });

      visitingStack.pop();
      visitingStructs.delete(structNode.name);
      resolvedStructs.set(structNode.name, structType);
      return structType;
    };

    node.structs.forEach((structNode) => {
      const structType = resolveStruct(structNode);
      structNode.structType = structType;
      structNode.symbol = Symbol.struct(structNode, structType);
      globalFunctionTable.set(structNode.symbol);
    });

    node.functions.forEach((functionNode) => {
      if (globalFunctionTable.get(functionNode.name)) throw new RedefinitionError(functionNode, functionNode.name);
      const previousOwner = this.currentStructRefOwner;
      this.currentStructRefOwner = functionNode;
      functionNode.parameters.forEach((parameter) => {
        parameter.type = this.resolveType(parameter.type, parameter);
      });
      if (functionNode.returnTypes) {
        functionNode.returnTypes = functionNode.returnTypes.map((returnType) => this.resolveType(returnType, functionNode));
      }
      this.currentStructRefOwner = previousOwner;
      globalFunctionTable.set(Symbol.userFunction(functionNode));
    });

    node.constants.forEach((constantNode) => {
      if (globalFunctionTable.get(constantNode.name)) throw new RedefinitionError(constantNode, constantNode.name);
      constantNode.type = this.resolveType(constantNode.type, constantNode);
      globalFunctionTable.set(Symbol.constant(constantNode));
    });

    node.functions = this.visitList(node.functions) as FunctionDefinitionNode[];
    node.contract = this.visitOptional(node.contract) as ContractNode | undefined;

    this.symbolTables.shift();
    return node;
  }

  visitContract(node: ContractNode): Node {
    node.symbolTable = new SymbolTable(this.symbolTables[0]);
    this.symbolTables.unshift(node.symbolTable);
    const previousOwner = this.currentStructRefOwner;
    this.currentStructRefOwner = node;

    node.parameters = this.visitList(node.parameters) as ParameterNode[];
    node.functions = this.visitList(node.functions) as FunctionDefinitionNode[];

    this.currentStructRefOwner = previousOwner;
    this.symbolTables.shift();
    return node;
  }

  visitParameter(node: ParameterNode): Node {
    if (this.symbolTables[0].get(node.name)) {
      throw new RedefinitionError(node, node.name);
    }

    node.type = this.resolveType(node.type, node);
    validateModifiers(node, node.modifiers, [Modifier.UNUSED]);

    node.symbol = Symbol.variable(node);
    this.symbolTables[0].set(node.symbol);
    return node;
  }

  visitFunctionDefinition(node: FunctionDefinitionNode): Node {
    this.currentFunction = node;
    const previousOwner = this.currentStructRefOwner;
    if (node.kind === FunctionKind.GLOBAL) {
      this.currentStructRefOwner = node;
    }

    if (node.kind === FunctionKind.CONTRACT) {
      if (this.contractFunctionNames.get(node.name)) {
        throw new RedefinitionError(node, node.name);
      }
      this.contractFunctionNames.set(node.name, true);
    }

    node.symbolTable = new SymbolTable(this.symbolTables[0]);
    this.symbolTables.unshift(node.symbolTable);

    node.parameters = this.visitList(node.parameters) as ParameterNode[];
    node.body = this.visit(node.body);

    this.symbolTables.shift();
    this.currentStructRefOwner = previousOwner;
    return node;
  }

  visitBlock(node: BlockNode): Node {
    node.symbolTable = new SymbolTable(this.symbolTables[0]);
    this.symbolTables.unshift(node.symbolTable);

    node.statements = this.visitOptionalList(node.statements) as StatementNode[];

    this.symbolTables.shift();
    return node;
  }

  visitFor(node: ForNode): Node {
    node.symbolTable = new SymbolTable(this.symbolTables[0]);
    this.symbolTables.unshift(node.symbolTable);

    node.init = this.visit(node.init) as VariableDefinitionNode | AssignNode;
    node.condition = this.visit(node.condition);
    node.update = this.visit(node.update) as AssignNode;
    node.block = this.visit(node.block);

    this.symbolTables.shift();
    return node;
  }

  visitVariableDefinition(node: VariableDefinitionNode): Node {
    if (this.symbolTables[0].get(node.name)) {
      throw new RedefinitionError(node, node.name);
    }

    node.type = this.resolveType(node.type, node);
    validateModifiers(node, node.modifiers, [Modifier.CONSTANT, Modifier.UNUSED]);

    node.expression = this.visit(node.expression);

    node.symbol = Symbol.variable(node);
    this.symbolTables[0].set(node.symbol);

    return node;
  }

  visitAssign(node: AssignNode): Node {
    node.identifier.symbol = this.resolveAssignmentTarget(node, node.identifier);
    node.expression = this.visit(node.expression);
    this.addReference(ReferenceKind.WRITE, node.identifier);
    return node;
  }

  visitTupleAssignment(node: TupleAssignmentNode): Node {
    const seenTargetNames = new Set<string>();
    node.targets.forEach((target) => {
      if (seenTargetNames.has(target.identifier.name)) {
        throw new DuplicateTupleTargetError(node, target.identifier.name);
      }
      seenTargetNames.add(target.identifier.name);

      if (target.isReassignment) {
        target.identifier.symbol = this.resolveAssignmentTarget(node, target.identifier);
        target.type = target.identifier.symbol.type;
      }
    });

    // Declare new targets after visiting the RHS so they cannot be referenced in their own declaration
    node.tuple = this.visit(node.tuple);

    node.targets
      .filter((target) => !target.isReassignment)
      .forEach((target) => {
        target.type = this.resolveType(target.type!, node);
        const definition = createTupleVariableDefinition(node, target);

        if (this.symbolTables[0].get(target.identifier.name)) {
          throw new RedefinitionError(definition, target.identifier.name);
        }

        validateModifiers(definition, definition.modifiers, [Modifier.CONSTANT, Modifier.UNUSED]);

        target.identifier.symbol = Symbol.variable(definition);
        this.symbolTables[0].set(target.identifier.symbol);
      });

    node.targets
      .filter((target) => target.isReassignment)
      .forEach((target) => this.addReference(ReferenceKind.WRITE, target.identifier));

    return node;
  }

  visitStructDestructuring(node: StructDestructuringNode): Node {
    this.expectedSymbolType = SymbolType.STRUCT;
    node.structIdentifier = this.visit(node.structIdentifier) as IdentifierNode;
    this.expectedSymbolType = SymbolType.VARIABLE;

    // Visit RHS before declaring targets so they cannot reference themselves in their own declaration
    node.expression = this.visit(node.expression);

    const structType = node.structIdentifier.symbol!.type as StructType;
    if (node.targets.length === 0) {
      throw new InvalidStructOperationError(
        node,
        `Struct destructuring for '${structType.name}' must bind at least one field`,
      );
    }

    const seenFieldNames = new Set<string>();
    const seenTargetNames = new Set<string>();
    node.targets.forEach((target) => {
      const field = structType.getField(target.fieldName);
      if (!field) {
        throw new InvalidStructOperationError(
          atLocation(node, target.location),
          `Struct '${structType.name}' has no field '${target.fieldName}'`,
        );
      }

      if (seenFieldNames.has(target.fieldName)) {
        throw new InvalidStructOperationError(
          atLocation(node, target.location),
          `Duplicate field '${target.fieldName}' in struct destructuring for '${structType.name}'`,
        );
      }
      seenFieldNames.add(target.fieldName);

      if (seenTargetNames.has(target.identifier.name)) {
        throw new InvalidStructOperationError(
          atLocation(node, target.location),
          `Duplicate target '${target.identifier.name}' in struct destructuring`,
        );
      }
      seenTargetNames.add(target.identifier.name);

      target.type = field.type;
      const definition = new VariableDefinitionNode(field.type, target.modifiers, target.identifier.name, node.expression);
      definition.location = target.location;

      if (this.symbolTables[0].get(target.identifier.name)) {
        throw new RedefinitionError(definition, target.identifier.name);
      }

      validateModifiers(definition, definition.modifiers, [Modifier.CONSTANT, Modifier.UNUSED]);

      target.identifier.symbol = Symbol.variable(definition);
      this.symbolTables[0].set(target.identifier.symbol);
    });

    return node;
  }

  visitFunctionCall(node: FunctionCallNode): Node {
    if (node.isUnsafeStructCast || node.isCheckedStructCast) {
      this.expectedSymbolType = SymbolType.STRUCT;
      node.identifier = this.visit(node.identifier) as IdentifierNode;
      this.expectedSymbolType = SymbolType.VARIABLE;
      node.parameters = this.visitList(node.parameters);
      return node;
    }

    const existingSymbol = this.symbolTables[0].get(node.identifier.name);
    this.expectedSymbolType = existingSymbol?.symbolType === SymbolType.STRUCT ? SymbolType.STRUCT : SymbolType.FUNCTION;
    node.identifier = this.visit(node.identifier) as IdentifierNode;
    this.expectedSymbolType = SymbolType.VARIABLE;
    node.parameters = this.visitList(node.parameters);
    return node;
  }

  visitStructLiteral(node: StructLiteralNode): Node {
    this.expectedSymbolType = SymbolType.STRUCT;
    node.identifier = this.visit(node.identifier) as IdentifierNode;
    this.expectedSymbolType = SymbolType.VARIABLE;
    node.fields = node.fields.map((field) => ({
      ...field,
      expression: this.visit(field.expression),
    }));
    return node;
  }

  visitInstantiation(node: InstantiationNode): Node {
    this.expectedSymbolType = SymbolType.CLASS;
    node.identifier = this.visit(node.identifier) as IdentifierNode;
    this.expectedSymbolType = SymbolType.VARIABLE;
    node.parameters = this.visitList(node.parameters);
    return node;
  }

  // Code generation evaluates the end before the start (element.split(end)[0].split(start)[1]), so the final use
  // of a variable (where it is rolled instead of picked) has to be tracked in that same order
  visitSlice(node: SliceNode): Node {
    node.element = this.visit(node.element);
    node.end = this.visit(node.end);
    node.start = this.visit(node.start);
    return node;
  }

  // When we enter a console statement,
  visitConsoleStatement(node: ConsoleStatementNode): Node {
    this.insideConsoleStatement = true;
    node.parameters = this.visitList(node.parameters) as ConsoleParameterNode[];
    this.insideConsoleStatement = false;

    return node;
  }

  visitIdentifier(node: IdentifierNode): Node {
    const symbol = this.symbolTables[0].get(node.name);
    if (!symbol) {
      throw new UndefinedReferenceError(node);
    }

    if (symbol.symbolType !== this.expectedSymbolType) {
      throw new InvalidSymbolTypeError(node, this.expectedSymbolType);
    }

    if (symbol.hasModifier(Modifier.UNUSED)) {
      throw new InvalidModifierError(node, `Cannot reference variable '${node.name}' because it is marked 'unused'`);
    }

    // Global constant references are replaced by their literal value, so all later passes
    // (type checking, literal-driven analysis, codegen) see a plain literal at the use site.
    if (symbol.definition instanceof ConstantDefinitionNode) {
      return createConstantLiteral(symbol.definition, node);
    }

    node.symbol = symbol;
    this.addReference(ReferenceKind.READ, node);
    if (symbol.symbolType === SymbolType.STRUCT) {
      this.recordStructReference(symbol.name);
    }

    // Keep track of final use of variables for code generation (excluding console statements and struct type references)
    if (!this.insideConsoleStatement && symbol.symbolType === SymbolType.VARIABLE) {
      this.currentFunction.opRolls.set(node.name, node);
    }

    return node;
  }

  private resolveType(type: Type, ownerNode: Node): Type {
    if (!(type instanceof StructType)) return type;

    const symbol = this.symbolTables[0].get(type.name);
    const reference = new IdentifierNode(type.name);
    reference.location = ownerNode.location;

    if (!symbol) {
      throw new UndefinedReferenceError(reference);
    }

    if (symbol.symbolType !== SymbolType.STRUCT) {
      reference.symbol = symbol;
      throw new InvalidSymbolTypeError(reference, SymbolType.STRUCT);
    }

    reference.symbol = symbol;
    this.addReference(ReferenceKind.READ, reference);
    this.recordStructReference(symbol.name);
    return symbol.type;
  }

  private recordStructReference(structName: string): void {
    if (!this.currentStructRefOwner) return;
    this.currentStructRefOwner.referencedStructs ??= new Set();
    this.currentStructRefOwner.referencedStructs.add(structName);
  }

  private addReference(kind: ReferenceKind, node: IdentifierNode): void {
    node.symbol!.references.push({ kind, node });
  }

  // Assignment targets are resolved without counting as a use of the variable, since only reads count
  private resolveAssignmentTarget(node: AssignNode | TupleAssignmentNode, identifier: IdentifierNode): Symbol {
    const symbol = this.symbolTables[0].get(identifier.name);

    if (!symbol) {
      throw new UndefinedReferenceError(identifier);
    }

    if (symbol.hasModifier(Modifier.CONSTANT)) {
      throw new ConstantModificationError(node, identifier.name);
    }

    if (symbol.symbolType !== SymbolType.VARIABLE) {
      throw new InvalidSymbolTypeError(identifier, SymbolType.VARIABLE);
    }

    if (symbol.hasModifier(Modifier.UNUSED)) {
      throw new InvalidModifierError(
        identifier,
        `Cannot assign to variable '${identifier.name}' because it is marked 'unused'`,
      );
    }

    // An assignment still needs the variable to be on the stack, so it does count as its final use for code generation
    this.currentFunction.opRolls.set(identifier.name, identifier);

    return symbol;
  }
}

function validateModifiers(node: ParameterNode | VariableDefinitionNode, modifiers: Modifier[], allowed: Modifier[]): void {
  const seen = new Set<Modifier>();

  modifiers.forEach((modifier) => {
    if (seen.has(modifier)) {
      throw new InvalidModifierError(node, `Duplicate modifier '${modifier}'`);
    }

    if (!allowed.includes(modifier)) {
      const target = node instanceof ParameterNode ? 'parameters' : 'variables';
      throw new InvalidModifierError(node, `Modifier '${modifier}' is not allowed on ${target}`);
    }

    seen.add(modifier);
  });
}

const RESERVED_STRUCT_FIELD_NAMES = new Set(['length', 'reverse', 'split', 'slice', 'with']);
const FIXED_INT_TYPE_REGEX = /^(u?)int(8|16|24|32|40|48|56|64)$/;

interface FixedIntSpec {
  width: number;
  unsigned: boolean;
}

function parseFixedIntSpec(typeName: string): FixedIntSpec | undefined {
  const match = FIXED_INT_TYPE_REGEX.exec(typeName);
  return match ? { width: Number(match[2]) / 8, unsigned: match[1] === 'u' } : undefined;
}

function buildStructType(
  node: StructDefinitionNode,
  resolveNestedStruct: (field: StructFieldNode, targetName: string) => StructType,
): StructType {
  if (node.fields.length === 0) {
    throw new InvalidStructDefinitionError(node, `Struct '${node.name}' must define at least one field`);
  }

  const seenFields = new Set<string>();
  const layoutFields: StructFieldLayout[] = [];
  let offset = 0;
  let hasDynamicTail = false;

  node.fields.forEach((field, index) => {
    if (seenFields.has(field.name)) {
      throw new InvalidStructDefinitionError(field, `Duplicate field '${field.name}' in struct '${node.name}'`);
    }
    seenFields.add(field.name);

    if (RESERVED_STRUCT_FIELD_NAMES.has(field.name)) {
      throw new InvalidStructDefinitionError(
        field,
        `Struct field name '${field.name}' in struct '${node.name}' conflicts with built-in member '.${field.name}'`,
      );
    }

    if (field.type instanceof StructType) {
      const intSpec = parseFixedIntSpec(field.type.name);
      if (intSpec !== undefined) {
        field.type = PrimitiveType.INT;
        layoutFields.push({
          name: field.name,
          type: PrimitiveType.INT,
          size: intSpec.width,
          offset,
          intWidth: intSpec.width,
          ...(intSpec.unsigned ? { intUnsigned: true } : {}),
        });
        offset += intSpec.width;
        return;
      }

      const nestedStructType = resolveNestedStruct(field, field.type.name);
      field.type = nestedStructType;

      if (nestedStructType.hasDynamicTail) {
        if (index !== node.fields.length - 1) {
          throw new InvalidStructDefinitionError(
            field,
            `Dynamic struct field '${field.name}' of type '${nestedStructType.name}' in struct '${node.name}' may only appear as the final field`,
          );
        }
        hasDynamicTail = true;
        layoutFields.push({ name: field.name, type: nestedStructType, size: undefined, offset });
        offset += nestedStructType.fixedSize;
        return;
      }

      layoutFields.push({ name: field.name, type: nestedStructType, size: nestedStructType.fixedSize, offset });
      offset += nestedStructType.fixedSize;
      return;
    }

    const size = getStructFieldSize(node, field, index);
    if (size === undefined) {
      hasDynamicTail = true;
    }

    layoutFields.push({ name: field.name, type: field.type, size, offset });

    if (size !== undefined) {
      offset += size;
    }
  });

  return new StructType(node.name, layoutFields, offset, hasDynamicTail);
}

function getStructFieldSize(structNode: StructDefinitionNode, field: StructFieldNode, index: number): number | undefined {
  if (field.type instanceof BytesType) {
    if (field.type.bound !== undefined) return field.type.bound;
    if (index !== structNode.fields.length - 1) {
      throw new InvalidStructDefinitionError(
        field,
        `Dynamic 'bytes' field '${field.name}' in struct '${structNode.name}' may only appear as the final field`,
      );
    }
    return undefined;
  }

  if (field.type === PrimitiveType.PUBKEY) return 33;
  if (field.type === PrimitiveType.SIG) return 65;
  if (field.type === PrimitiveType.DATASIG) return 64;

  throw new InvalidStructDefinitionError(
    field,
    `Unsupported field type '${field.type}' for field '${field.name}' in struct '${structNode.name}'; ` +
      'structs only support fixed-size byte types (byte, bytesN, pubkey, sig, datasig), fixed-width integers (int8..int64, uint8..uint64), nested structs, or a trailing bytes field',
  );
}

function atLocation(node: Node, location: Location): Node {
  const located = Object.create(Object.getPrototypeOf(node)) as Node;
  return Object.assign(located, node, { location });
}

function createTupleVariableDefinition(node: TupleAssignmentNode, target: TupleAssignmentTarget): VariableDefinitionNode {
  const definition = new VariableDefinitionNode(target.type!, target.modifiers, target.identifier.name, node.tuple);
  definition.location = node.location;
  return definition;
}
