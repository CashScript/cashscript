import {
  Artifact,
  ArtifactStruct,
  ArtifactStructField,
  CompilerOptions,
  DebugInformation,
  Script,
  scriptToAsm,
  StructFieldLayout,
  StructType,
} from '@cashscript/utils';
import { version } from '../index.js';
import { Ast } from '../ast/AST.js';

export function generateArtifact(
  ast: Ast,
  script: Script,
  source: string,
  debug: DebugInformation,
  compilerOptions: CompilerOptions,
  fingerprint: string,
): Artifact {
  const { contract } = ast;
  if (!contract) throw new Error('Internal error: cannot generate an artifact for a source file with no contract');

  const constructorInputs = contract.parameters.map((parameter) => ({
    name: parameter.name,
    type: parameter.type.toString(),
    ...(parameter.structName ? { struct: parameter.structName } : {}),
  }));

  const abi = contract.functions.map((func) => ({
    name: func.name,
    inputs: func.parameters.map((parameter) => ({
      name: parameter.name,
      type: parameter.type.toString(),
      ...(parameter.structName ? { struct: parameter.structName } : {}),
    })),
  }));

  const structs = buildArtifactStructs(ast);
  const bytecode = scriptToAsm(script);

  return {
    contractName: contract.name,
    constructorInputs,
    abi,
    ...(structs ? { structs } : {}),
    bytecode,
    source,
    fingerprint,
    debug,
    compiler: {
      name: 'cashc',
      version,
      options: compilerOptions,
    },
    updatedAt: new Date().toISOString(),
  };
}

function buildArtifactStructs(ast: Ast): ArtifactStruct[] | undefined {
  const includedNames = new Set<string>();

  for (const struct of ast.structs) {
    if (struct.sourceFile === undefined) {
      includedNames.add(struct.name);
    }
  }

  for (const name of ast.contract?.referencedStructs ?? []) {
    includedNames.add(name);
  }

  for (const func of ast.functions) {
    for (const name of func.referencedStructs ?? []) {
      includedNames.add(name);
    }
  }

  // Transitively include nested structs referenced as field types of any included struct
  const structByName = new Map(ast.structs.map((struct) => [struct.name, struct]));
  const queue = [...includedNames];
  while (queue.length > 0) {
    const currentName = queue.pop()!;
    const structNode = structByName.get(currentName);
    if (!structNode?.structType) continue;

    for (const field of structNode.structType.fields) {
      if (field.type instanceof StructType && !includedNames.has(field.type.name)) {
        includedNames.add(field.type.name);
        queue.push(field.type.name);
      }
    }
  }

  const includedStructs = ast.structs.filter((struct) => includedNames.has(struct.name));
  if (includedStructs.length === 0) return undefined;

  return includedStructs.map((struct) => {
    const structType = struct.structType!;
    return {
      name: structType.name,
      fields: structType.fields.map(buildArtifactStructField),
      fixedSize: structType.fixedSize,
      hasDynamicTail: structType.hasDynamicTail,
    };
  });
}

function buildArtifactStructField(field: StructFieldLayout): ArtifactStructField {
  if (field.intWidth !== undefined) {
    const prefix = field.intUnsigned ? 'uint' : 'int';
    return {
      name: field.name,
      type: `${prefix}${field.intWidth * 8}`,
      size: field.intWidth,
      offset: field.offset,
    };
  }

  if (field.type instanceof StructType) {
    return {
      name: field.name,
      type: field.type.underlyingType.toString(),
      struct: field.type.name,
      ...(field.size !== undefined ? { size: field.size } : {}),
      offset: field.offset,
    };
  }

  return {
    name: field.name,
    type: field.type.toString(),
    ...(field.size !== undefined ? { size: field.size } : {}),
    offset: field.offset,
  };
}

// strip verbose debug info from artifact for production use
export function stripArtifact(artifact: Artifact): Omit<Artifact, 'debug'> {
  delete artifact.debug;
  return artifact;
}
