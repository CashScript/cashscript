import { Artifact, ArtifactStruct, CompilerOptions, DebugInformation, Script, scriptToAsm } from '@cashscript/utils';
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
  const includedStructs = ast.structs.filter(
    (struct) => struct.sourceFile === undefined || (struct.symbol?.references.length ?? 0) > 0,
  );
  if (includedStructs.length === 0) return undefined;

  return includedStructs.map((struct) => {
    const structType = struct.structType!;
    return {
      name: structType.name,
      fields: structType.fields.map((field) => ({
        name: field.name,
        type: field.type.toString(),
        ...(field.size !== undefined ? { size: field.size } : {}),
        offset: field.offset,
      })),
      fixedSize: structType.fixedSize,
      hasDynamicTail: structType.hasDynamicTail,
    };
  });
}

// strip verbose debug info from artifact for production use
export function stripArtifact(artifact: Artifact): Omit<Artifact, 'debug'> {
  delete artifact.debug;
  return artifact;
}
