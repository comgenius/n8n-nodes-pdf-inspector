import type {
	IDataObject,
	IExecuteFunctions,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
} from 'n8n-workflow';
import { NodeOperationError } from 'n8n-workflow';

interface PdfClassification {
	pdfType: string;
	pageCount: number;
	pagesNeedingOcr: number[];
	confidence: number;
}

interface PageRegions {
	page: number;
	regions: number[][];
}

interface RegionText {
	text: string;
	needsOcr: boolean;
	ocrReason?: string;
}

interface PageRegionTexts {
	page: number;
	regions: RegionText[];
}

type SourceModule = {
	classifyPdf: (buffer: Buffer) => PdfClassification;
	extractTextInRegions: (buffer: Buffer, pageRegions: PageRegions[]) => PageRegionTexts[];
};

let sourceModule: SourceModule | undefined;

async function loadSource(): Promise<SourceModule> {
	if (!sourceModule) {
		sourceModule = (await import('@firecrawl/pdf-inspector')) as unknown as SourceModule;
	}
	return sourceModule;
}

function toBuffer(data: Buffer | Uint8Array): Buffer {
	return Buffer.isBuffer(data) ? data : Buffer.from(data);
}

function parsePageRegions(raw: unknown, itemIndex: number, node: unknown): PageRegions[] {
	let value: unknown = raw;
	if (typeof value === 'string') {
		try {
			value = JSON.parse(value);
		} catch (err) {
			throw new NodeOperationError(
				node as never,
				`Page Regions must be valid JSON: ${(err as Error).message}`,
				{ itemIndex },
			);
		}
	}
	if (!Array.isArray(value)) {
		throw new NodeOperationError(
			node as never,
			'Page Regions must be a JSON array of { page, regions } objects.',
			{ itemIndex },
		);
	}
	return value as PageRegions[];
}

export class PdfInspector implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'PDF Inspector',
		name: 'pdfInspector',
		icon: 'file:pdfInspector.svg',
		group: ['transform'],
		version: 1,
		subtitle: '={{ $parameter["operation"] }}',
		description: 'Fast PDF classification and region-based text extraction (native Rust via napi).',
		defaults: {
			name: 'PDF Inspector',
		},
		inputs: ['main'],
		outputs: ['main'],
		properties: [
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				options: [
					{
						name: 'Classify PDF',
						value: 'classify',
						description:
							'Detect whether a PDF is text-based, scanned, image-based, or mixed, and which pages need OCR',
						action: 'Classify a PDF',
					},
					{
						name: 'Extract Text in Regions',
						value: 'extractRegions',
						description:
							'Extract text within bounding-box regions on specified pages, with per-region needsOcr flags',
						action: 'Extract text in regions',
					},
				],
				default: 'classify',
			},
			{
				displayName: 'Binary Property',
				name: 'binaryPropertyName',
				type: 'string',
				default: 'data',
				required: true,
				description: 'Name of the binary property that contains the PDF bytes',
			},
			{
				displayName: 'Page Regions',
				name: 'pageRegions',
				type: 'json',
				default:
					'[\n  {\n    "page": 0,\n    "regions": [\n      [0, 0, 300, 400]\n    ]\n  }\n]',
				required: true,
				description:
					'Array of { page, regions } objects. `page` is 0-indexed. Each region is `[x1, y1, x2, y2]` in PDF points, top-left origin.',
				displayOptions: {
					show: {
						operation: ['extractRegions'],
					},
				},
			},
		],
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const returnData: INodeExecutionData[] = [];

		const source = await loadSource();

		for (let i = 0; i < items.length; i++) {
			try {
				const operation = this.getNodeParameter('operation', i) as string;
				const binaryPropertyName = this.getNodeParameter('binaryPropertyName', i) as string;

				this.helpers.assertBinaryData(i, binaryPropertyName);
				const pdfBytes = await this.helpers.getBinaryDataBuffer(i, binaryPropertyName);
				const buffer = toBuffer(pdfBytes);

				let result: IDataObject;

				switch (operation) {
					case 'classify': {
						const classification = source.classifyPdf(buffer);
						result = { ...(classification as unknown as IDataObject) };
						break;
					}
					case 'extractRegions': {
						const raw = this.getNodeParameter('pageRegions', i);
						const pageRegions = parsePageRegions(raw, i, this.getNode());
						const extracted = source.extractTextInRegions(buffer, pageRegions);
						result = { pages: extracted as unknown as IDataObject[] };
						break;
					}
					default:
						throw new NodeOperationError(
							this.getNode(),
							`Unknown operation: ${operation}`,
							{ itemIndex: i },
						);
				}

				returnData.push({
					json: result,
					pairedItem: { item: i },
				});
			} catch (error) {
				if (this.continueOnFail()) {
					const err = error as Error & { code?: string };
					returnData.push({
						json: { error: err.message, code: err.code ?? null },
						pairedItem: { item: i },
					});
					continue;
				}
				throw new NodeOperationError(this.getNode(), error as Error, { itemIndex: i });
			}
		}

		return [returnData];
	}
}
