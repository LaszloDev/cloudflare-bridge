// Every resource of the Shopify catalog, and the lookup by model.

import { shopifyCarrierServiceResource } from "./resources/shopifyCarrierService";
import { shopifyCartResource } from "./resources/shopifyCart";
import { shopifyCartLineItemResource } from "./resources/shopifyCartLineItem";
import { shopifyCatalogResource } from "./resources/shopifyCatalog";
import { shopifyCheckoutResource } from "./resources/shopifyCheckout";
import { shopifyCollectionProductResource } from "./resources/shopifyCollectionProduct";
import { shopifyCollectionResource } from "./resources/shopifyCollection";
import { shopifyCustomerResource } from "./resources/shopifyCustomer";
import { shopifyCustomerAddressResource } from "./resources/shopifyCustomerAddress";
import { shopifyDeliveryMethodResource } from "./resources/shopifyDeliveryMethod";
import { shopifyDomainResource } from "./resources/shopifyDomain";
import { shopifyDraftOrderResource } from "./resources/shopifyDraftOrder";
import { shopifyDraftOrderLineItemResource } from "./resources/shopifyDraftOrderLineItem";
import { shopifyDraftOrderPlatformDiscountResource } from "./resources/shopifyDraftOrderPlatformDiscount";
import { shopifyDraftOrderPlatformDiscountAllocationResource } from "./resources/shopifyDraftOrderPlatformDiscountAllocation";
import { shopifyExchangeLineItemResource } from "./resources/shopifyExchangeLineItem";
import { shopifyFileResource } from "./resources/shopifyFile";
import { shopifyFulfillmentResource } from "./resources/shopifyFulfillment";
import { shopifyFulfillmentEventResource } from "./resources/shopifyFulfillmentEvent";
import { shopifyFulfillmentHoldResource } from "./resources/shopifyFulfillmentHold";
import { shopifyFulfillmentLineItemResource } from "./resources/shopifyFulfillmentLineItem";
import { shopifyFulfillmentOrderResource } from "./resources/shopifyFulfillmentOrder";
import { shopifyFulfillmentOrderDestinationResource } from "./resources/shopifyFulfillmentOrderDestination";
import { shopifyFulfillmentOrderLineItemResource } from "./resources/shopifyFulfillmentOrderLineItem";
import { shopifyFulfillmentOrderMerchantRequestResource } from "./resources/shopifyFulfillmentOrderMerchantRequest";
import { shopifyFulfillmentServiceResource } from "./resources/shopifyFulfillmentService";
import { shopifyGdprRequestResource } from "./resources/shopifyGdprRequest";
import { shopifyOrderResource } from "./resources/shopifyOrder";
import { shopifyOrderAdjustmentResource } from "./resources/shopifyOrderAdjustment";
import { shopifyOrderLineItemResource } from "./resources/shopifyOrderLineItem";
import { shopifyOrderTransactionResource } from "./resources/shopifyOrderTransaction";
import { shopifyPaymentScheduleResource } from "./resources/shopifyPaymentSchedule";
import { shopifyPaymentTermsResource } from "./resources/shopifyPaymentTerms";
import { shopifyPriceListResource } from "./resources/shopifyPriceList";
import { shopifyPriceListPriceResource } from "./resources/shopifyPriceListPrice";
import { shopifyProductResource } from "./resources/shopifyProduct";
import { shopifyProductMediaResource } from "./resources/shopifyProductMedia";
import { shopifyProductVariantResource } from "./resources/shopifyProductVariant";
import { shopifyProductVariantMediaResource } from "./resources/shopifyProductVariantMedia";
import { shopifyQuantityPriceBreakResource } from "./resources/shopifyQuantityPriceBreak";
import { shopifyRefundResource } from "./resources/shopifyRefund";
import { shopifyRefundDutyResource } from "./resources/shopifyRefundDuty";
import { shopifyRefundLineItemResource } from "./resources/shopifyRefundLineItem";
import { shopifyReturnResource } from "./resources/shopifyReturn";
import { shopifyReturnLineItemResource } from "./resources/shopifyReturnLineItem";
import { shopifyReturnShippingFeeResource } from "./resources/shopifyReturnShippingFee";
import { shopifyReverseDeliveryResource } from "./resources/shopifyReverseDelivery";
import { shopifyReverseDeliveryLineItemResource } from "./resources/shopifyReverseDeliveryLineItem";
import { shopifyReverseFulfillmentOrderResource } from "./resources/shopifyReverseFulfillmentOrder";
import { shopifyReverseFulfillmentOrderDispositionResource } from "./resources/shopifyReverseFulfillmentOrderDisposition";
import { shopifyReverseFulfillmentOrderLineItemResource } from "./resources/shopifyReverseFulfillmentOrderLineItem";
import { shopifyShippingLineResource } from "./resources/shopifyShippingLine";
import { shopifyShopResource } from "./resources/shopifyShop";
import { shopifyTenderTransactionResource } from "./resources/shopifyTenderTransaction";
import type { ShopifyResource } from "./types";

export * from "./types";
export {
  shopifyCarrierServiceResource,
  shopifyCartResource,
  shopifyCartLineItemResource,
  shopifyCatalogResource,
  shopifyCheckoutResource,
  shopifyCollectionProductResource,
  shopifyCollectionResource,
  shopifyCustomerResource,
  shopifyCustomerAddressResource,
  shopifyDeliveryMethodResource,
  shopifyDomainResource,
  shopifyDraftOrderResource,
  shopifyDraftOrderLineItemResource,
  shopifyDraftOrderPlatformDiscountResource,
  shopifyDraftOrderPlatformDiscountAllocationResource,
  shopifyExchangeLineItemResource,
  shopifyFileResource,
  shopifyFulfillmentResource,
  shopifyFulfillmentEventResource,
  shopifyFulfillmentHoldResource,
  shopifyFulfillmentLineItemResource,
  shopifyFulfillmentOrderResource,
  shopifyFulfillmentOrderDestinationResource,
  shopifyFulfillmentOrderLineItemResource,
  shopifyFulfillmentOrderMerchantRequestResource,
  shopifyFulfillmentServiceResource,
  shopifyGdprRequestResource,
  shopifyOrderResource,
  shopifyOrderAdjustmentResource,
  shopifyOrderLineItemResource,
  shopifyOrderTransactionResource,
  shopifyPaymentScheduleResource,
  shopifyPaymentTermsResource,
  shopifyPriceListResource,
  shopifyPriceListPriceResource,
  shopifyProductResource,
  shopifyProductMediaResource,
  shopifyProductVariantResource,
  shopifyProductVariantMediaResource,
  shopifyQuantityPriceBreakResource,
  shopifyRefundResource,
  shopifyRefundDutyResource,
  shopifyRefundLineItemResource,
  shopifyReturnResource,
  shopifyReturnLineItemResource,
  shopifyReturnShippingFeeResource,
  shopifyReverseDeliveryResource,
  shopifyReverseDeliveryLineItemResource,
  shopifyReverseFulfillmentOrderResource,
  shopifyReverseFulfillmentOrderDispositionResource,
  shopifyReverseFulfillmentOrderLineItemResource,
  shopifyShippingLineResource,
  shopifyShopResource,
  shopifyTenderTransactionResource,
};

const RESOURCES: readonly ShopifyResource[] = [
  shopifyCarrierServiceResource,
  shopifyCartResource,
  shopifyCartLineItemResource,
  shopifyCatalogResource,
  shopifyCheckoutResource,
  shopifyCollectionProductResource,
  shopifyCollectionResource,
  shopifyCustomerResource,
  shopifyCustomerAddressResource,
  shopifyDeliveryMethodResource,
  shopifyDomainResource,
  shopifyDraftOrderResource,
  shopifyDraftOrderLineItemResource,
  shopifyDraftOrderPlatformDiscountResource,
  shopifyDraftOrderPlatformDiscountAllocationResource,
  shopifyExchangeLineItemResource,
  shopifyFileResource,
  shopifyFulfillmentResource,
  shopifyFulfillmentEventResource,
  shopifyFulfillmentHoldResource,
  shopifyFulfillmentLineItemResource,
  shopifyFulfillmentOrderResource,
  shopifyFulfillmentOrderDestinationResource,
  shopifyFulfillmentOrderLineItemResource,
  shopifyFulfillmentOrderMerchantRequestResource,
  shopifyFulfillmentServiceResource,
  shopifyGdprRequestResource,
  shopifyOrderResource,
  shopifyOrderAdjustmentResource,
  shopifyOrderLineItemResource,
  shopifyOrderTransactionResource,
  shopifyPaymentScheduleResource,
  shopifyPaymentTermsResource,
  shopifyPriceListResource,
  shopifyPriceListPriceResource,
  shopifyProductResource,
  shopifyProductMediaResource,
  shopifyProductVariantResource,
  shopifyProductVariantMediaResource,
  shopifyQuantityPriceBreakResource,
  shopifyRefundResource,
  shopifyRefundDutyResource,
  shopifyRefundLineItemResource,
  shopifyReturnResource,
  shopifyReturnLineItemResource,
  shopifyReturnShippingFeeResource,
  shopifyReverseDeliveryResource,
  shopifyReverseDeliveryLineItemResource,
  shopifyReverseFulfillmentOrderResource,
  shopifyReverseFulfillmentOrderDispositionResource,
  shopifyReverseFulfillmentOrderLineItemResource,
  shopifyShippingLineResource,
  shopifyShopResource,
  shopifyTenderTransactionResource,
];

const resourceByModel = new Map(
  RESOURCES.map((resource) => [resource.model, resource])
);

/** The catalog entry of a model; undefined for a model that mirrors nothing. */
export const shopifyResourceOf = (
  modelName: string
): ShopifyResource | undefined => resourceByModel.get(modelName);
