// Stand-ins for `@gadgetinc/react/auto/polaris`, covering the props the
// admin app uses: AutoTable (a paged Polaris IndexTable over useFindMany) and
// a small AutoForm / AutoInput / AutoSubmit for create forms.

import {
  BlockStack,
  Button,
  IndexTable,
  Text,
  TextField,
  type IndexTableProps,
} from "@shopify/polaris";
import {
  createContext,
  useCallback,
  useContext,
  useState,
  type CSSProperties,
  type FormEvent,
  type ReactNode,
} from "react";

import { modelNameOf } from "./client";
import { useAction, useFindMany } from "./react";

type RecordData = Record<string, any>;

type CustomColumn = {
  header: string;
  render?: (props: { record: RecordData }) => ReactNode;
  field?: string;
  style?: CSSProperties;
};

type Column = string | CustomColumn;

const CELL_STYLE: CSSProperties = {
  maxWidth: "200px",
  whiteSpace: "nowrap",
  overflow: "hidden",
  textOverflow: "ellipsis",
};

const headerOf = (column: Column): string =>
  typeof column === "string"
    ? column
        .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .replace(/^./, (first) => first.toUpperCase())
    : column.header;

const displayValue = (value: unknown): ReactNode => {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) return value.toLocaleString();
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
};

/** `shopifyProductVariant` → "product variant" / "product variants". */
const resourceNameOf = (
  model: unknown
): { singular: string; plural: string } => {
  const singular = (modelNameOf(model) ?? "record")
    .replace(/^(app|shopify)(?=[A-Z])/, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase();
  return { singular, plural: `${singular}s` };
};

const renderCell = (column: Column, record: RecordData): ReactNode => {
  if (typeof column === "string") return displayValue(record[column]);
  if (column.render) return column.render({ record });
  if (column.field) return displayValue(record[column.field]);
  return "";
};

export function AutoTable(props: {
  model: unknown;
  columns?: Column[];
  select?: RecordData;
  filter?: unknown;
  sort?: unknown;
  search?: string;
  pageSize?: number;
  selectable?: boolean;
  onClick?: (record: RecordData) => void;
  emptyState?: ReactNode;
  resourceName?: { singular: string; plural: string };
  condensed?: boolean;
  live?: boolean;
}) {
  const [cursor, setCursor] = useState<{
    after?: string | null;
    before?: string | null;
  }>({});
  const pageSize = props.pageSize ?? 50;
  const columns: Column[] =
    props.columns ??
    Object.keys(props.select ?? { id: true }).filter((key) => key !== "id");

  const [{ data, fetching, error }] = useFindMany(props.model, {
    select: props.select,
    filter: props.filter,
    sort: props.sort,
    search: props.search,
    ...(cursor.before
      ? { last: pageSize, before: cursor.before }
      : { first: pageSize, after: cursor.after }),
  });

  const records = data ? [...data] : [];
  const headings = columns.map((column) => ({
    title: headerOf(column),
  })) as IndexTableProps["headings"];
  const resourceName = props.resourceName ?? resourceNameOf(props.model);

  if (error) {
    return (
      <div style={{ padding: "16px" }}>
        <Text as="p" tone="critical">
          Could not load {resourceName.plural}: {error.message}
        </Text>
      </div>
    );
  }

  return (
    <IndexTable
      resourceName={resourceName}
      itemCount={records.length}
      headings={headings}
      selectable={false}
      loading={fetching}
      condensed={props.condensed}
      emptyState={props.emptyState}
      pagination={{
        hasNext: Boolean(data?.hasNextPage),
        hasPrevious: Boolean(data?.hasPreviousPage),
        onNext: () => setCursor({ after: data?.endCursor }),
        onPrevious: () => setCursor({ before: data?.startCursor }),
      }}
    >
      {records.map((record, position) => (
        <IndexTable.Row
          id={String(record.id)}
          key={String(record.id)}
          position={position}
          onClick={props.onClick ? () => props.onClick!(record) : undefined}
        >
          {columns.map((column, columnPosition) => (
            <IndexTable.Cell key={columnPosition}>
              <div
                style={{
                  ...CELL_STYLE,
                  ...(typeof column === "string" ? {} : column.style),
                }}
              >
                {renderCell(column, record)}
              </div>
            </IndexTable.Cell>
          ))}
        </IndexTable.Row>
      ))}
    </IndexTable>
  );
}

type FormContextValue = {
  values: RecordData;
  setValue: (field: string, value: string) => void;
  submitting: boolean;
};

const FormContext = createContext<FormContextValue | null>(null);

export function AutoForm(props: {
  action: (...callArguments: any[]) => Promise<any>;
  defaultValues?: RecordData;
  onSuccess?: (record: any) => void;
  successContent?: ReactNode;
  findBy?: unknown;
  title?: string;
  children?: ReactNode;
}) {
  const [values, setValues] = useState<RecordData>({});
  const [{ fetching, error }, run] = useAction(props.action);
  const [succeeded, setSucceeded] = useState(false);

  const setValue = useCallback((field: string, value: string) => {
    setValues((previous) => ({ ...previous, [field]: value }));
  }, []);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const defaults = props.defaultValues ?? {};
    // Defaults may be nested under the model name; typed values join them.
    const nestedKey = Object.keys(defaults).find(
      (key) =>
        typeof defaults[key] === "object" &&
        defaults[key] !== null &&
        !Array.isArray(defaults[key])
    );
    const variables = nestedKey
      ? { ...defaults, [nestedKey]: { ...defaults[nestedKey], ...values } }
      : { ...defaults, ...values };
    const result = await run(variables);
    if (!result.error) {
      setSucceeded(true);
      props.onSuccess?.(result.data);
    }
  };

  if (!props.children) {
    return (
      <Text as="p" tone="subdued">
        This form is not available yet.
      </Text>
    );
  }
  if (succeeded && props.successContent) return <>{props.successContent}</>;

  return (
    <FormContext.Provider value={{ values, setValue, submitting: fetching }}>
      <form onSubmit={submit}>
        <BlockStack gap="300">
          {props.children}
          {error && (
            <Text as="p" tone="critical">
              {error.message}
            </Text>
          )}
        </BlockStack>
      </form>
    </FormContext.Provider>
  );
}

export function AutoInput(props: { field: string; label?: string }) {
  const form = useContext(FormContext);
  if (!form) return null;
  return (
    <TextField
      label={props.label ?? props.field}
      value={String(form.values[props.field] ?? "")}
      onChange={(value) => form.setValue(props.field, value)}
      autoComplete="off"
    />
  );
}

export function AutoSubmit(props: { children?: ReactNode }) {
  const form = useContext(FormContext);
  return (
    <Button submit variant="primary" loading={form?.submitting}>
      {(props.children ?? "Submit") as string}
    </Button>
  );
}
