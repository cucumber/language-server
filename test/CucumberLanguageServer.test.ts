import assert from 'node:assert'
import { Duplex } from 'node:stream'
import { WasmParserAdapter } from '@cucumber/language-service/wasm'
import { NullLogger, StreamMessageReader, StreamMessageWriter } from 'vscode-jsonrpc/node'
import {
  ConfigurationRequest,
  type Connection,
  createProtocolConnection,
  DidChangeConfigurationNotification,
  type DidChangeConfigurationParams,
  InitializedNotification,
  type InitializeParams,
  InitializeRequest,
  InsertTextFormat,
  LogMessageNotification,
  type ProtocolConnection,
  TextDocuments,
} from 'vscode-languageserver'
import { createConnection } from 'vscode-languageserver/node'
import { type CompletionParams, CompletionRequest } from 'vscode-languageserver-protocol'
import { TextDocument } from 'vscode-languageserver-textdocument'
import { type CompletionItem, CompletionItemKind } from 'vscode-languageserver-types'

import { CucumberLanguageServer } from '../src/CucumberLanguageServer.js'
import { NodeFiles } from '../src/node/NodeFiles.js'
import type { Settings } from '../src/types.js'

describe('CucumberLanguageServer', () => {
  let rootPath = process.cwd()
  let inputStream: Duplex
  let outputStream: Duplex
  let clientConnection: ProtocolConnection
  let serverConnection: Connection
  let documents: TextDocuments<TextDocument>

  beforeEach(async () => {
    inputStream = new TestStream()
    outputStream = new TestStream()
    serverConnection = createConnection(inputStream, outputStream)
    documents = new TextDocuments(TextDocument)

    new CucumberLanguageServer(
      serverConnection,
      documents,
      new WasmParserAdapter('node_modules/@cucumber/language-service/dist'),
      (rootUri) => new NodeFiles(rootUri),
      () => undefined
    )
    serverConnection.listen()

    const initializeParams: InitializeParams = {
      rootUri: `file://${rootPath}`,
      processId: NaN, // This id is used by vscode-languageserver. Set as NaN so that the watchdog responsible for watching this process does not run.
      capabilities: {
        workspace: {
          configuration: true,
          didChangeWatchedFiles: {
            dynamicRegistration: true,
          },
        },
        textDocument: {
          moniker: {
            dynamicRegistration: false,
          },
          completion: {
            completionItem: {
              snippetSupport: true,
            },
          },
          semanticTokens: {
            tokenTypes: [],
            tokenModifiers: [],
            formats: [],
            requests: {},
          },
          formatting: {
            dynamicRegistration: true,
          },
        },
      },
      workspaceFolders: null,
    }
    clientConnection = createProtocolConnection(
      new StreamMessageReader(outputStream),
      new StreamMessageWriter(inputStream),
      NullLogger
    )
    clientConnection.onError((err) => {
      console.error('ERROR', err)
    })
    // Ignore log messages
    clientConnection.onNotification(LogMessageNotification.type, () => undefined)
    clientConnection.onUnhandledNotification((n) => {
      console.error('Unhandled notification', n)
    })
    clientConnection.listen()
    const { serverInfo } = await clientConnection.sendRequest(
      InitializeRequest.type,
      initializeParams
    )
    assert.strictEqual(serverInfo?.name, 'Cucumber Language Server')
  })

  afterEach(() => {
    clientConnection.end()
    clientConnection.dispose()
    serverConnection.dispose()
  })

  context('textDocument/completion', () => {
    const fileExtensions = [
      // Javascript
      'js',
      'cjs',
      'mjs',

      // Typescript
      'ts',
      'cts',
      'mts',
    ]

    for (const fileExtension of fileExtensions) {
      it(`returns completion items for *.${fileExtension} files`, async () => {
        // First we need to configure the server, telling it where to find Gherkin documents and Glue code.
        // Note that *pushing* settings from the client to the server is deprecated in the LSP. We're only using it
        // here because it's easier to implement in the test.
        const settings: Settings = {
          features: ['testdata/gherkin/*.feature'],
          glue: [`testdata/{javascript,typescript}/*.${fileExtension}`],
          parameterTypes: [],
          snippetTemplates: {},
        }
        const configParams: DidChangeConfigurationParams = {
          settings,
        }
        await clientConnection.sendNotification(
          DidChangeConfigurationNotification.type,
          configParams
        )

        // TODO: Wait for a WorkDoneProgressEnd notification instead
        await new Promise((resolve) => setTimeout(resolve, 1000))

        // Create a document for auto completion
        documents.get = () =>
          TextDocument.create(
            'testdoc',
            'gherkin',
            1,
            `Feature: Hello
  Scenario: World
    Given I have
    `
          )
        const completionParams: CompletionParams = {
          textDocument: {
            uri: 'features/test.feature',
          },
          position: {
            line: 2, // The step line
            character: 16, // End of the step line
          },
        }
        const completionItems = await clientConnection.sendRequest(
          CompletionRequest.type,
          completionParams
        )
        const expected: CompletionItem[] = [
          {
            label: 'I have {int} cukes',
            filterText: 'I have',
            sortText: '1000',
            insertTextFormat: InsertTextFormat.Snippet,
            kind: CompletionItemKind.Text,
            labelDetails: {},
            textEdit: {
              // biome-ignore lint/suspicious/noTemplateCurlyInString: LSP snippet syntax, not a template
              newText: 'I have ${1|5,8|} cukes',
              range: {
                start: {
                  line: 2,
                  character: 10,
                },
                end: {
                  line: 2,
                  character: 16,
                },
              },
            },
          },
        ]
        assert.deepStrictEqual(completionItems, expected)
      })
    }

    context('with default settings', () => {
      before(() => {
        rootPath = `${process.cwd()}/testdata/default-globs`
      })

      after(() => {
        rootPath = process.cwd()
      })

      it('finds glue in module-specific JavaScript and TypeScript files', async () => {
        await clientConnection.sendNotification(InitializedNotification.type, {})

        // TODO: Wait for a WorkDoneProgressEnd notification instead
        await new Promise((resolve) => setTimeout(resolve, 1000))

        documents.get = () =>
          TextDocument.create(
            'testdoc',
            'gherkin',
            1,
            `Feature: Hello
  Scenario: World
    Given I have
    `
          )
        const completionItems = (await clientConnection.sendRequest(CompletionRequest.type, {
          textDocument: {
            uri: 'features/test.feature',
          },
          position: {
            line: 2,
            character: 16,
          },
        })) as CompletionItem[]

        assert.deepStrictEqual(completionItems.map((item) => item.label).sort(), [
          'I have {int} cjs cukes',
          'I have {int} cts cukes',
          'I have {int} mjs cukes',
          'I have {int} mts cukes',
        ])
      })
    })
  })

  describe('workspace/didChangeConfiguration', () => {
    async function pushSettingsAndGetCompletionLabels(settings: unknown): Promise<string[]> {
      await clientConnection.sendNotification(DidChangeConfigurationNotification.type, {
        settings,
      })

      // TODO: Wait for a WorkDoneProgressEnd notification instead
      await new Promise((resolve) => setTimeout(resolve, 1000))

      documents.get = () =>
        TextDocument.create(
          'testdoc',
          'gherkin',
          1,
          `Feature: Hello
  Scenario: World
    Given I have
    `
        )
      const completionItems = (await clientConnection.sendRequest(CompletionRequest.type, {
        textDocument: {
          uri: 'features/test.feature',
        },
        position: {
          line: 2,
          character: 16,
        },
      })) as CompletionItem[] | null
      return (completionItems ?? []).map((item) => item.label).sort()
    }

    it('uses settings nested under the cucumber section', async () => {
      const labels = await pushSettingsAndGetCompletionLabels({
        cucumber: {
          features: ['testdata/gherkin/*.feature'],
          glue: ['testdata/javascript/*.js'],
        },
      })

      assert.deepStrictEqual(labels, ['I have {int} cukes'])
    })

    it('pulls settings when the pushed settings are empty', async () => {
      clientConnection.onRequest(ConfigurationRequest.type, () => [
        {
          features: ['testdata/gherkin/*.feature'],
          glue: ['testdata/javascript/*.js'],
        },
      ])

      const labels = await pushSettingsAndGetCompletionLabels({})

      assert.deepStrictEqual(labels, ['I have {int} cukes'])
    })

    describe('with partial settings', () => {
      before(() => {
        rootPath = `${process.cwd()}/testdata/default-globs`
      })

      after(() => {
        rootPath = process.cwd()
      })

      it('uses defaults for settings missing from the push', async () => {
        const labels = await pushSettingsAndGetCompletionLabels({
          features: ['features/**/*.feature'],
        })

        assert.deepStrictEqual(labels, [
          'I have {int} cjs cukes',
          'I have {int} cts cukes',
          'I have {int} mjs cukes',
          'I have {int} mts cukes',
        ])
      })
    })
  })
})

class TestStream extends Duplex {
  _write(chunk: string, _encoding: string, done: () => void) {
    this.emit('data', chunk)
    done()
  }

  _read() {
    // no-op
  }
}
